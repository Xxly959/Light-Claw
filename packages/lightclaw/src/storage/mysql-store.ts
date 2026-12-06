import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPool, type PoolOptions } from "mysql2/promise";
import {
	type AppendMessageInput,
	type AppendSessionRunEventInput,
	type BeginIdempotencyInput,
	type BeginIdempotencyResult,
	type CompleteIdempotencyInput,
	type CompleteSessionRunInput,
	type CreateSessionInput,
	type CreateSessionRunInput,
	type CursorPage,
	decodeMessageCursor,
	decodeSessionCursor,
	encodeMessageCursor,
	encodeSessionCursor,
	INTERRUPTED_MESSAGE_CONTENT,
	type InterruptedSessionCandidate,
	isTerminalRunStatus,
	type MarkRunRunningInput,
	type MessageRecord,
	type MessageRole,
	type MysqlPoolMetricsSnapshot,
	normalizePageLimit,
	type ReconciledInterruptedSession,
	type ReleaseIdempotencyInput,
	type RenewIdempotencyLeaseInput,
	type RenewRunLeaseInput,
	type SessionRecord,
	type SessionRepository,
	type SessionRepositoryHealth,
	type SessionRunEventRecord,
	type SessionRunEventType,
	type SessionRunRecord,
	type SessionRunStatus,
	StaleFencingTokenError,
} from "./session-repository.js";

export type MysqlParam = string | number | bigint | boolean | Date | null;
export type MysqlParams = MysqlParam[];

export interface MysqlConnectionLike {
	execute(sql: string, values?: MysqlParams): Promise<[unknown, unknown]>;
	query(sql: string, values?: MysqlParams): Promise<[unknown, unknown]>;
	beginTransaction(): Promise<void>;
	commit(): Promise<void>;
	rollback(): Promise<void>;
	release(): void;
	once?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface MysqlPoolLike {
	execute(sql: string, values?: MysqlParams): Promise<[unknown, unknown]>;
	query(sql: string, values?: MysqlParams): Promise<[unknown, unknown]>;
	getConnection(): Promise<MysqlConnectionLike>;
	end(): Promise<void>;
	on?(event: "connection" | "acquire" | "release" | "enqueue", listener: (...args: unknown[]) => void): unknown;
}

export interface MysqlStoreConfig {
	url?: string;
	host?: string;
	port?: number;
	user?: string;
	password?: string;
	database?: string;
	connectionLimit?: number;
	queueLimit?: number;
	connectTimeoutMs?: number;
	migrationsDir?: string;
}

export interface MysqlSessionRepositoryOptions {
	config?: MysqlStoreConfig;
	pool?: MysqlPoolLike;
	migrationsDir?: string;
}

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/mysql", import.meta.url));

function toIsoTimestamp(value: unknown): string {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "string") {
		const trimmed = value.trim();
		const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
			? `${trimmed.replace(" ", "T")}Z`
			: trimmed;
		const parsed = Date.parse(normalized);
		if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
	}
	return new Date().toISOString();
}

function asString(value: unknown): string {
	return typeof value === "string" ? value : value == null ? "" : String(value);
}

function asOptionalString(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length === 0) return undefined;
	return value;
}

function asNumber(value: unknown): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return 0;
}

function asOptionalNumber(value: unknown): number | undefined {
	if (value === null || value === undefined) return undefined;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function toOptionalIsoTimestamp(value: unknown): string | undefined {
	if (value === null || value === undefined) return undefined;
	return toIsoTimestamp(value);
}

function mapSessionRow(row: Record<string, unknown>): SessionRecord {
	return {
		id: asString(row.id),
		userId: asString(row.user_id),
		title: asString(row.title),
		modelProvider: asString(row.model_provider),
		modelId: asString(row.model_id),
		messageCount: asNumber(row.message_count),
		lastFencingToken: asNumber(row.last_fencing_token),
		totalInputTokens: asNumber(row.total_input_tokens),
		totalOutputTokens: asNumber(row.total_output_tokens),
		totalCostUsd: Number(asNumber(row.total_cost_usd).toFixed(6)),
		createdAt: toIsoTimestamp(row.created_at),
		updatedAt: toIsoTimestamp(row.updated_at),
	};
}

function mapMessageRow(row: Record<string, unknown>): MessageRecord {
	const roleRaw = asString(row.role);
	const role: MessageRole =
		roleRaw === "user" || roleRaw === "assistant" || roleRaw === "system" || roleRaw === "tool"
			? roleRaw
			: "assistant";
	return {
		id: asNumber(row.id),
		sessionId: asString(row.session_id),
		userId: asString(row.user_id),
		seq: asNumber(row.seq),
		role,
		content: asString(row.content),
		...(asOptionalString(row.request_id) ? { requestId: asOptionalString(row.request_id) } : {}),
		...(asOptionalString(row.model_id) ? { modelId: asOptionalString(row.model_id) } : {}),
		inputTokens: asNumber(row.input_tokens),
		outputTokens: asNumber(row.output_tokens),
		costUsd: Number(asNumber(row.cost_usd).toFixed(6)),
		...(asOptionalString(row.stop_reason) ? { stopReason: asOptionalString(row.stop_reason) } : {}),
		createdAt: toIsoTimestamp(row.created_at),
	};
}

function mapSessionRunRow(row: Record<string, unknown>): SessionRunRecord {
	const statusRaw = asString(row.status);
	const status: SessionRunStatus =
		statusRaw === "queued" ||
		statusRaw === "running" ||
		statusRaw === "completed" ||
		statusRaw === "failed" ||
		statusRaw === "aborted" ||
		statusRaw === "interrupted"
			? statusRaw
			: "interrupted";
	const userMsgSeq = asOptionalNumber(row.user_message_seq);
	const assistantMsgSeq = asOptionalNumber(row.assistant_message_seq);
	const startedAt = toOptionalIsoTimestamp(row.started_at);
	const completedAt = toOptionalIsoTimestamp(row.completed_at);
	return {
		id: asString(row.id),
		sessionId: asString(row.session_id),
		userId: asString(row.user_id),
		requestId: asString(row.request_id),
		inputContent: asString(row.input_content),
		status,
		ownerInstanceId: asString(row.owner_instance_id),
		heartbeatAt: toIsoTimestamp(row.heartbeat_at),
		leaseExpiresAt: toIsoTimestamp(row.lease_expires_at),
		...(userMsgSeq !== undefined ? { userMessageSeq: userMsgSeq } : {}),
		...(assistantMsgSeq !== undefined ? { assistantMessageSeq: assistantMsgSeq } : {}),
		lastEventId: asNumber(row.last_event_id),
		...(asOptionalString(row.stop_reason) ? { stopReason: asOptionalString(row.stop_reason) } : {}),
		...(asOptionalString(row.error_code) ? { errorCode: asOptionalString(row.error_code) } : {}),
		...(asOptionalString(row.error_message) ? { errorMessage: asOptionalString(row.error_message) } : {}),
		createdAt: toIsoTimestamp(row.created_at),
		...(startedAt ? { startedAt } : {}),
		...(completedAt ? { completedAt } : {}),
		updatedAt: toIsoTimestamp(row.updated_at),
	};
}

function mapSessionRunEventRow(row: Record<string, unknown>): SessionRunEventRecord {
	const typeRaw = asString(row.event_type);
	const eventType: SessionRunEventType =
		typeRaw === "start" || typeRaw === "delta" || typeRaw === "tool" || typeRaw === "done" || typeRaw === "error"
			? typeRaw
			: "error";
	return {
		id: asNumber(row.id),
		runId: asString(row.run_id),
		eventId: asNumber(row.event_id),
		eventType,
		payloadJson: asString(row.payload_json),
		createdAt: toIsoTimestamp(row.created_at),
	};
}

function splitSqlStatements(sql: string): string[] {
	return sql
		.split(/;\s*(?:\r?\n|$)/)
		.map((part) => part.trim())
		.filter(Boolean);
}

function asRows(result: unknown): Array<Record<string, unknown>> {
	return Array.isArray(result) ? (result as Array<Record<string, unknown>>) : [];
}

function asHeader(result: unknown): { insertId?: number; affectedRows?: number } {
	if (result && typeof result === "object" && !Array.isArray(result)) {
		const rec = result as Record<string, unknown>;
		return {
			insertId: typeof rec.insertId === "number" ? rec.insertId : undefined,
			affectedRows: typeof rec.affectedRows === "number" ? rec.affectedRows : undefined,
		};
	}
	return {};
}

function isMysqlDuplicateKeyError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const rec = error as { code?: unknown; errno?: unknown };
	return rec.code === "ER_DUP_ENTRY" || rec.errno === 1062;
}

export function buildMysqlPoolOptions(config: MysqlStoreConfig): PoolOptions {
	const connectionLimit = config.connectionLimit ?? 10;
	const queueLimit = config.queueLimit ?? 100;
	const connectTimeout = config.connectTimeoutMs ?? 5_000;
	if (config.url) {
		return {
			uri: config.url,
			waitForConnections: true,
			connectionLimit,
			queueLimit,
			connectTimeout,
			enableKeepAlive: true,
			keepAliveInitialDelay: 10_000,
			timezone: "Z",
			decimalNumbers: true,
			charset: "utf8mb4",
		};
	}
	return {
		host: config.host ?? "127.0.0.1",
		port: config.port ?? 3306,
		user: config.user ?? "root",
		password: config.password ?? "",
		database: config.database ?? "lightclaw",
		waitForConnections: true,
		connectionLimit,
		queueLimit,
		connectTimeout,
		enableKeepAlive: true,
		keepAliveInitialDelay: 10_000,
		timezone: "Z",
		decimalNumbers: true,
		charset: "utf8mb4",
	};
}

export class MysqlSessionRepository implements SessionRepository {
	readonly driver = "mysql" as const;
	private readonly pool: MysqlPoolLike;
	private readonly ownsPool: boolean;
	private readonly migrationsDir: string;
	private readonly connectionLimit: number;
	private readonly liveConnections = new Set<unknown>();
	private readonly activeConnections = new Set<unknown>();
	private readonly trackedConnections = new WeakSet<object>();
	private enqueuedTotal = 0;
	private acquiredTotal = 0;
	private releasedTotal = 0;
	private initialized = false;
	private closed = false;

	constructor(options: MysqlSessionRepositoryOptions) {
		if (options.pool) {
			this.pool = options.pool;
			this.ownsPool = false;
			this.connectionLimit = options.config?.connectionLimit ?? 10;
		} else {
			const poolOptions = buildMysqlPoolOptions(options.config ?? {});
			this.pool = createPool(poolOptions);
			this.ownsPool = true;
			this.connectionLimit = poolOptions.connectionLimit ?? 10;
		}
		this.migrationsDir = options.migrationsDir ?? options.config?.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
		this.attachPoolEventListeners();
	}

	private trackConnectionLifecycle(conn: unknown): void {
		if (!conn || typeof conn !== "object" || this.trackedConnections.has(conn)) {
			return;
		}
		this.trackedConnections.add(conn);
		const emitter = conn as { once?: (event: string, listener: () => void) => unknown };
		if (typeof emitter.once === "function") {
			const onClosed = () => {
				this.liveConnections.delete(conn);
				this.activeConnections.delete(conn);
			};
			emitter.once("end", onClosed);
			emitter.once("error", onClosed);
		}
	}

	/** 仅通过 mysql2 公开连接池事件（connection/acquire/release/enqueue）统计池状态，不读取私有内部字段。 */
	private attachPoolEventListeners(): void {
		if (typeof this.pool.on !== "function") return;
		this.pool.on("connection", (conn: unknown) => {
			if (conn !== undefined) {
				this.liveConnections.add(conn);
				this.trackConnectionLifecycle(conn);
			}
		});
		this.pool.on("acquire", (conn: unknown) => {
			if (conn !== undefined) {
				this.liveConnections.add(conn);
				this.activeConnections.add(conn);
				this.trackConnectionLifecycle(conn);
			}
			this.acquiredTotal += 1;
		});
		this.pool.on("release", (conn: unknown) => {
			if (conn !== undefined) {
				this.activeConnections.delete(conn);
			}
			this.releasedTotal += 1;
		});
		this.pool.on("enqueue", () => {
			this.enqueuedTotal += 1;
		});
	}

	getPoolMetrics(): MysqlPoolMetricsSnapshot {
		const total = this.liveConnections.size;
		const active = this.activeConnections.size;
		return {
			connectionLimit: this.connectionLimit,
			total,
			active,
			idle: Math.max(0, total - active),
			enqueuedTotal: this.enqueuedTotal,
			acquiredTotal: this.acquiredTotal,
			releasedTotal: this.releasedTotal,
		};
	}

	private assertOpen(): void {
		if (this.closed) throw new Error("MysqlSessionRepository 已关闭");
	}

	async init(): Promise<void> {
		this.assertOpen();
		if (this.initialized) return;

		const migConn = await this.pool.getConnection();
		try {
			const [lockRaw] = await migConn.query("SELECT GET_LOCK('lightclaw_schema_migrations', 30) AS acquired");
			const lockRows = asRows(lockRaw);
			if (lockRows.length > 0 && lockRows[0].acquired !== undefined && asNumber(lockRows[0].acquired) !== 1) {
				throw new Error("无法获取 MySQL 迁移锁（lightclaw_schema_migrations）");
			}

			await migConn.execute(`
				CREATE TABLE IF NOT EXISTS schema_migrations (
					version INT UNSIGNED NOT NULL,
					filename VARCHAR(255) NOT NULL,
					checksum CHAR(64) NOT NULL,
					applied_at DATETIME(3) NOT NULL,
					PRIMARY KEY (version)
				) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
			`);

			const [appliedRaw] = await migConn.query(
				"SELECT version, checksum FROM schema_migrations ORDER BY version ASC",
			);
			const applied = new Map<number, string>();
			for (const row of asRows(appliedRaw)) {
				applied.set(asNumber(row.version), asString(row.checksum));
			}

			const files = readdirSync(this.migrationsDir)
				.filter((name) => /^\d+.*\.sql$/.test(name))
				.sort((a, b) => a.localeCompare(b));

			for (const filename of files) {
				const versionMatch = filename.match(/^(\d+)/);
				if (!versionMatch) continue;
				const version = Number.parseInt(versionMatch[1], 10);
				const sql = readFileSync(join(this.migrationsDir, filename), "utf8");
				const checksum = createHash("sha256").update(sql, "utf8").digest("hex");

				const existingChecksum = applied.get(version);
				if (existingChecksum !== undefined) {
					if (existingChecksum !== checksum) {
						throw new Error(`MySQL 迁移校验失败：${filename} (v${version}) 内容已被修改`);
					}
					continue;
				}

				await migConn.beginTransaction();
				try {
					for (const statement of splitSqlStatements(sql)) {
						await migConn.query(statement);
					}
					await migConn.execute(
						"INSERT INTO schema_migrations (version, filename, checksum, applied_at) VALUES (?, ?, ?, ?)",
						[version, filename, checksum, new Date()],
					);
					await migConn.commit();
				} catch (error) {
					try {
						await migConn.rollback();
					} catch {}
					throw error;
				}
			}

			this.initialized = true;
		} finally {
			try {
				await migConn.query("SELECT RELEASE_LOCK('lightclaw_schema_migrations')");
			} catch {}
			migConn.release();
		}
	}

	async createSession(input: CreateSessionInput): Promise<SessionRecord> {
		this.assertOpen();
		const id = input.id?.trim() || randomUUID();
		const now = new Date();
		const title = (input.title ?? "").trim().slice(0, 255);
		const modelProvider = (input.modelProvider ?? "").trim().slice(0, 64);
		const modelId = (input.modelId ?? "").trim().slice(0, 128);

		await this.pool.execute(
			`INSERT INTO sessions (
				id, user_id, title, model_provider, model_id,
				message_count, last_fencing_token, total_input_tokens, total_output_tokens, total_cost_usd,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?)`,
			[id, input.userId, title, modelProvider, modelId, now, now],
		);

		return {
			id,
			userId: input.userId,
			title,
			modelProvider,
			modelId,
			messageCount: 0,
			lastFencingToken: 0,
			totalInputTokens: 0,
			totalOutputTokens: 0,
			totalCostUsd: 0,
			createdAt: now.toISOString(),
			updatedAt: now.toISOString(),
		};
	}

	async getSessionForUser(sessionId: string, userId: string): Promise<SessionRecord | undefined> {
		this.assertOpen();
		const [rowsRaw] = await this.pool.execute(
			`SELECT id, user_id, title, model_provider, model_id,
				message_count, last_fencing_token, total_input_tokens, total_output_tokens, total_cost_usd,
				created_at, updated_at
			FROM sessions
			WHERE id = ? AND user_id = ?
			LIMIT 1`,
			[sessionId, userId],
		);
		const rows = asRows(rowsRaw);
		return rows[0] ? mapSessionRow(rows[0]) : undefined;
	}

	async listSessionsForUser(
		userId: string,
		options: { limit?: number; cursor?: string } = {},
	): Promise<CursorPage<SessionRecord>> {
		this.assertOpen();
		const limit = normalizePageLimit(options.limit, 20, 100);
		const cursor = options.cursor ? decodeSessionCursor(options.cursor) : undefined;
		const fetchLimit = limit + 1;

		const [rowsRaw] = cursor
			? await this.pool.execute(
					`SELECT id, user_id, title, model_provider, model_id,
						message_count, last_fencing_token, total_input_tokens, total_output_tokens, total_cost_usd,
						created_at, updated_at
					FROM sessions
					WHERE user_id = ? AND (updated_at < ? OR (updated_at = ? AND id < ?))
					ORDER BY updated_at DESC, id DESC
					LIMIT ${fetchLimit}`,
					[userId, new Date(cursor.updatedAt), new Date(cursor.updatedAt), cursor.id],
				)
			: await this.pool.execute(
					`SELECT id, user_id, title, model_provider, model_id,
						message_count, last_fencing_token, total_input_tokens, total_output_tokens, total_cost_usd,
						created_at, updated_at
					FROM sessions
					WHERE user_id = ?
					ORDER BY updated_at DESC, id DESC
					LIMIT ${fetchLimit}`,
					[userId],
				);

		const mapped = asRows(rowsRaw).map(mapSessionRow);
		const hasMore = mapped.length > limit;
		const items = hasMore ? mapped.slice(0, limit) : mapped;
		const last = items[items.length - 1];
		return {
			items,
			hasMore,
			...(hasMore && last ? { nextCursor: encodeSessionCursor(last) } : {}),
		};
	}

	async appendMessage(input: AppendMessageInput): Promise<MessageRecord | undefined> {
		this.assertOpen();
		const now = new Date();
		const inputTokens = Math.max(0, Math.trunc(input.inputTokens ?? 0));
		const outputTokens = Math.max(0, Math.trunc(input.outputTokens ?? 0));
		const costUsd = Number(Math.max(0, input.costUsd ?? 0).toFixed(6));

		const conn = await this.pool.getConnection();
		try {
			await conn.beginTransaction();
			// InnoDB 行锁：按 session 行串行化并发写入并核验归属，seq = message_count + 1 消除并发冲突。
			const [lockedRaw] = await conn.execute(
				"SELECT id, message_count, last_fencing_token FROM sessions WHERE id = ? AND user_id = ? FOR UPDATE",
				[input.sessionId, input.userId],
			);
			const lockedRows = asRows(lockedRaw);
			if (lockedRows.length === 0) {
				await conn.rollback();
				return undefined;
			}
			const currentFencingToken = asNumber(lockedRows[0].last_fencing_token);
			if (input.fencingToken !== undefined && input.fencingToken < currentFencingToken) {
				await conn.rollback();
				throw new StaleFencingTokenError(input.sessionId, input.fencingToken, currentFencingToken);
			}
			const nextSeq = asNumber(lockedRows[0].message_count) + 1;

			const [insertRaw] = await conn.execute(
				`INSERT INTO messages (
					session_id, user_id, seq, role, content,
					request_id, model_id, input_tokens, output_tokens, cost_usd,
					stop_reason, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					input.sessionId,
					input.userId,
					nextSeq,
					input.role,
					input.content,
					input.requestId ?? null,
					input.modelId ?? null,
					inputTokens,
					outputTokens,
					costUsd,
					input.stopReason ?? null,
					now,
				],
			);

			await conn.execute(
				`UPDATE sessions
				SET message_count = ?,
					last_fencing_token = GREATEST(last_fencing_token, ?),
					total_input_tokens = total_input_tokens + ?,
					total_output_tokens = total_output_tokens + ?,
					total_cost_usd = total_cost_usd + ?,
					updated_at = ?
				WHERE id = ? AND user_id = ?`,
				[nextSeq, input.fencingToken ?? 0, inputTokens, outputTokens, costUsd, now, input.sessionId, input.userId],
			);

			await conn.commit();
			const insertHeader = asHeader(insertRaw);
			return {
				id: insertHeader.insertId ?? nextSeq,
				sessionId: input.sessionId,
				userId: input.userId,
				seq: nextSeq,
				role: input.role,
				content: input.content,
				...(input.requestId ? { requestId: input.requestId } : {}),
				...(input.modelId ? { modelId: input.modelId } : {}),
				inputTokens,
				outputTokens,
				costUsd,
				...(input.stopReason ? { stopReason: input.stopReason } : {}),
				createdAt: now.toISOString(),
			};
		} catch (error) {
			try {
				await conn.rollback();
			} catch {}
			throw error;
		} finally {
			conn.release();
		}
	}

	async listMessagesForUser(
		sessionId: string,
		userId: string,
		options: { limit?: number; cursor?: string } = {},
	): Promise<CursorPage<MessageRecord> | undefined> {
		this.assertOpen();
		const limit = normalizePageLimit(options.limit, 50, 200);
		const cursor = options.cursor ? decodeMessageCursor(options.cursor) : undefined;

		// 先按 sessions 主键 + user_id 校验归属，messages 查询直接走 uk_messages_session_seq 覆盖/范围扫描。
		const session = await this.getSessionForUser(sessionId, userId);
		if (!session) return undefined;

		const fetchLimit = limit + 1;
		const [rowsRaw] = cursor
			? await this.pool.execute(
					`SELECT id, session_id, user_id, seq, role, content,
						request_id, model_id, input_tokens, output_tokens, cost_usd,
						stop_reason, created_at
					FROM messages
					WHERE session_id = ? AND seq > ?
					ORDER BY seq ASC
					LIMIT ${fetchLimit}`,
					[sessionId, cursor.seq],
				)
			: await this.pool.execute(
					`SELECT id, session_id, user_id, seq, role, content,
						request_id, model_id, input_tokens, output_tokens, cost_usd,
						stop_reason, created_at
					FROM messages
					WHERE session_id = ?
					ORDER BY seq ASC
					LIMIT ${fetchLimit}`,
					[sessionId],
				);

		const mapped = asRows(rowsRaw).map(mapMessageRow);
		const hasMore = mapped.length > limit;
		const items = hasMore ? mapped.slice(0, limit) : mapped;
		const last = items[items.length - 1];
		return {
			items,
			hasMore,
			...(hasMore && last ? { nextCursor: encodeMessageCursor(last) } : {}),
		};
	}

	async deleteSessionForUser(sessionId: string, userId: string): Promise<boolean> {
		this.assertOpen();
		const [resRaw] = await this.pool.execute("DELETE FROM sessions WHERE id = ? AND user_id = ?", [
			sessionId,
			userId,
		]);
		return (asHeader(resRaw).affectedRows ?? 0) > 0;
	}

	async beginIdempotency(input: BeginIdempotencyInput): Promise<BeginIdempotencyResult> {
		this.assertOpen();
		const now = input.now ?? new Date();
		const nowMs = now.getTime();
		const leaseExpiresAt = new Date(nowMs + Math.max(100, input.leaseTtlMs));
		const expiresAt = new Date(nowMs + Math.max(100, input.recordTtlMs));

		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				await this.pool.execute(
					`INSERT INTO idempotency_keys (
						user_id, idempotency_key, session_id, request_hash, status,
						lease_owner, http_status, response_json,
						lease_expires_at, expires_at, created_at, updated_at
					) VALUES (?, ?, ?, ?, 'in_progress', ?, NULL, NULL, ?, ?, ?, ?)`,
					[
						input.userId,
						input.idempotencyKey,
						input.sessionId,
						input.requestHash,
						input.leaseOwner,
						leaseExpiresAt,
						expiresAt,
						now,
						now,
					],
				);
				return { outcome: "acquired", takenOver: false };
			} catch (error) {
				if (!isMysqlDuplicateKeyError(error)) throw error;
			}

			const conn = await this.pool.getConnection();
			try {
				await conn.beginTransaction();
				const [rowsRaw] = await conn.execute(
					`SELECT id, request_hash, status, http_status, response_json, lease_expires_at, expires_at
					FROM idempotency_keys
					WHERE user_id = ? AND idempotency_key = ?
					FOR UPDATE`,
					[input.userId, input.idempotencyKey],
				);
				const rows = asRows(rowsRaw);
				if (rows.length === 0) {
					await conn.rollback();
					continue;
				}
				const existing = rows[0];
				const existingId = asNumber(existing.id);
				const existingExpiresMs = Date.parse(toIsoTimestamp(existing.expires_at));
				if (Number.isFinite(existingExpiresMs) && existingExpiresMs <= nowMs) {
					await conn.execute(
						`UPDATE idempotency_keys
						SET session_id = ?, request_hash = ?, status = 'in_progress', lease_owner = ?,
							http_status = NULL, response_json = NULL,
							lease_expires_at = ?, expires_at = ?, created_at = ?, updated_at = ?
						WHERE id = ?`,
						[
							input.sessionId,
							input.requestHash,
							input.leaseOwner,
							leaseExpiresAt,
							expiresAt,
							now,
							now,
							existingId,
						],
					);
					await conn.commit();
					return { outcome: "acquired", takenOver: false };
				}

				if (asString(existing.request_hash) !== input.requestHash) {
					await conn.commit();
					return { outcome: "mismatch" };
				}

				const status = asString(existing.status);
				if (status === "completed") {
					const httpStatus = asNumber(existing.http_status) || 200;
					const responseJson = asString(existing.response_json);
					await conn.commit();
					return { outcome: "replay", httpStatus, responseJson };
				}

				const leaseIso = toIsoTimestamp(existing.lease_expires_at);
				const existingLeaseMs = Date.parse(leaseIso);
				if (Number.isFinite(existingLeaseMs) && existingLeaseMs > nowMs) {
					await conn.commit();
					return { outcome: "in_progress", leaseExpiresAt: leaseIso };
				}

				await conn.execute(
					`UPDATE idempotency_keys
					SET session_id = ?, lease_owner = ?, lease_expires_at = ?, expires_at = ?, updated_at = ?
					WHERE id = ?`,
					[input.sessionId, input.leaseOwner, leaseExpiresAt, expiresAt, now, existingId],
				);
				await conn.commit();
				return { outcome: "acquired", takenOver: true };
			} catch (error) {
				try {
					await conn.rollback();
				} catch {}
				throw error;
			} finally {
				conn.release();
			}
		}

		throw new Error("幂等键并发竞争重试超出上限");
	}

	async renewIdempotencyLease(input: RenewIdempotencyLeaseInput): Promise<boolean> {
		this.assertOpen();
		const [resRaw] = await this.pool.execute(
			`UPDATE idempotency_keys
			SET lease_expires_at = ?, updated_at = ?
			WHERE user_id = ? AND idempotency_key = ? AND status = 'in_progress' AND lease_owner = ?`,
			[input.leaseExpiresAt, input.now ?? new Date(), input.userId, input.idempotencyKey, input.leaseOwner],
		);
		return (asHeader(resRaw).affectedRows ?? 0) === 1;
	}

	async completeIdempotency(input: CompleteIdempotencyInput): Promise<boolean> {
		this.assertOpen();
		const [resRaw] = await this.pool.execute(
			`UPDATE idempotency_keys
			SET status = 'completed', http_status = ?, response_json = ?, expires_at = ?, updated_at = ?
			WHERE user_id = ? AND idempotency_key = ? AND status = 'in_progress' AND lease_owner = ?`,
			[
				input.httpStatus,
				input.responseJson,
				input.expiresAt,
				input.now ?? new Date(),
				input.userId,
				input.idempotencyKey,
				input.leaseOwner,
			],
		);
		return (asHeader(resRaw).affectedRows ?? 0) === 1;
	}

	async releaseIdempotency(input: ReleaseIdempotencyInput): Promise<boolean> {
		this.assertOpen();
		const [resRaw] = await this.pool.execute(
			`DELETE FROM idempotency_keys
			WHERE user_id = ? AND idempotency_key = ? AND status = 'in_progress' AND lease_owner = ?`,
			[input.userId, input.idempotencyKey, input.leaseOwner],
		);
		return (asHeader(resRaw).affectedRows ?? 0) === 1;
	}

	async purgeExpiredIdempotencyKeys(now: Date = new Date()): Promise<number> {
		this.assertOpen();
		const [resRaw] = await this.pool.execute("DELETE FROM idempotency_keys WHERE expires_at <= ?", [now]);
		return asHeader(resRaw).affectedRows ?? 0;
	}

	async purgeExpiredAndStaleIdempotencyKeys(now: Date = new Date()): Promise<number> {
		this.assertOpen();
		const [r1] = await this.pool.execute("DELETE FROM idempotency_keys WHERE expires_at <= ?", [now]);
		const [r2] = await this.pool.execute(
			"DELETE FROM idempotency_keys WHERE status = 'in_progress' AND lease_expires_at <= ?",
			[now],
		);
		return (asHeader(r1).affectedRows ?? 0) + (asHeader(r2).affectedRows ?? 0);
	}

	async listInterruptedSessionCandidates(): Promise<InterruptedSessionCandidate[]> {
		this.assertOpen();
		const [candidatesRaw] = await this.pool.query(
			`SELECT s.id AS session_id, s.user_id
			FROM sessions s
			INNER JOIN messages m
				ON m.session_id = s.id AND m.seq = s.message_count
			WHERE s.message_count > 0 AND m.role = 'user'`,
		);
		return asRows(candidatesRaw)
			.map((row) => ({ sessionId: asString(row.session_id), userId: asString(row.user_id) }))
			.filter((row) => row.sessionId.length > 0 && row.userId.length > 0);
	}

	async reconcileInterruptedSessionById(
		sessionId: string,
		userId: string,
		fencingToken?: number,
	): Promise<ReconciledInterruptedSession | undefined> {
		this.assertOpen();
		if (!sessionId || !userId) return undefined;

		const conn = await this.pool.getConnection();
		try {
			await conn.beginTransaction();
			const [lockedRaw] = await conn.execute(
				"SELECT id, message_count, last_fencing_token FROM sessions WHERE id = ? AND user_id = ? FOR UPDATE",
				[sessionId, userId],
			);
			const locked = asRows(lockedRaw);
			if (locked.length === 0) {
				await conn.rollback();
				return undefined;
			}
			const currentCount = asNumber(locked[0].message_count);
			if (currentCount <= 0) {
				await conn.rollback();
				return undefined;
			}
			const currentFencingToken = asNumber(locked[0].last_fencing_token);
			if (fencingToken !== undefined && fencingToken < currentFencingToken) {
				await conn.rollback();
				throw new StaleFencingTokenError(sessionId, fencingToken, currentFencingToken);
			}
			const [lastRaw] = await conn.execute(
				"SELECT seq, role, content, created_at, request_id, model_id FROM messages WHERE session_id = ? AND seq = ? LIMIT 1",
				[sessionId, currentCount],
			);
			const lastRows = asRows(lastRaw);
			if (lastRows.length === 0 || asString(lastRows[0].role) !== "user") {
				await conn.rollback();
				return undefined;
			}

			const now = new Date();
			const assistantSeq = currentCount + 1;
			const userContent = asString(lastRows[0].content);
			const userCreatedAt = toIsoTimestamp(lastRows[0].created_at);
			const requestId = asOptionalString(lastRows[0].request_id);
			const modelId = asOptionalString(lastRows[0].model_id);
			await conn.execute(
				`INSERT INTO messages (
					session_id, user_id, seq, role, content,
					request_id, model_id, input_tokens, output_tokens, cost_usd,
					stop_reason, created_at
				) VALUES (?, ?, ?, 'assistant', ?, ?, ?, 0, 0, 0, 'interrupted', ?)`,
				[sessionId, userId, assistantSeq, INTERRUPTED_MESSAGE_CONTENT, requestId ?? null, modelId ?? null, now],
			);
			await conn.execute(
				"UPDATE sessions SET message_count = ?, last_fencing_token = GREATEST(last_fencing_token, ?), updated_at = ? WHERE id = ? AND user_id = ?",
				[assistantSeq, fencingToken ?? 0, now, sessionId, userId],
			);
			await conn.execute("DELETE FROM idempotency_keys WHERE session_id = ? AND status = 'in_progress'", [
				sessionId,
			]);
			await conn.commit();
			return {
				sessionId,
				userId,
				userSeq: currentCount,
				userContent,
				userCreatedAt,
				assistantSeq,
				...(requestId ? { requestId } : {}),
			};
		} catch (error) {
			try {
				await conn.rollback();
			} catch {}
			throw error;
		} finally {
			conn.release();
		}
	}

	async reconcileInterruptedSessions(): Promise<ReconciledInterruptedSession[]> {
		this.assertOpen();
		const reconcileNow = new Date();
		const candidates = await this.listInterruptedSessionCandidates();
		const reconciled: ReconciledInterruptedSession[] = [];

		for (const candidate of candidates) {
			const item = await this.reconcileInterruptedSessionById(candidate.sessionId, candidate.userId);
			if (item) reconciled.push(item);
		}

		await this.purgeExpiredAndStaleIdempotencyKeys(reconcileNow);

		return reconciled;
	}

	async createRun(input: CreateSessionRunInput): Promise<SessionRunRecord> {
		this.assertOpen();
		const now = input.now ?? new Date();
		const leaseExpiresAt = new Date(now.getTime() + Math.max(500, input.leaseTtlMs));
		const id = input.id?.trim() || randomUUID();
		await this.pool.execute(
			`INSERT INTO session_runs (
				id, session_id, user_id, request_id, input_content,
				status, owner_instance_id, heartbeat_at, lease_expires_at,
				last_event_id, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, 0, ?, ?)`,
			[
				id,
				input.sessionId,
				input.userId,
				input.requestId,
				input.inputContent,
				input.ownerInstanceId,
				now,
				leaseExpiresAt,
				now,
				now,
			],
		);
		const nowIso = now.toISOString();
		return {
			id,
			sessionId: input.sessionId,
			userId: input.userId,
			requestId: input.requestId,
			inputContent: input.inputContent,
			status: "queued",
			ownerInstanceId: input.ownerInstanceId,
			heartbeatAt: nowIso,
			leaseExpiresAt: leaseExpiresAt.toISOString(),
			lastEventId: 0,
			createdAt: nowIso,
			updatedAt: nowIso,
		};
	}

	async getRunForUser(runId: string, userId: string): Promise<SessionRunRecord | undefined> {
		this.assertOpen();
		const [rowsRaw] = await this.pool.execute(
			`SELECT id, session_id, user_id, request_id, input_content,
				status, owner_instance_id, heartbeat_at, lease_expires_at,
				user_message_seq, assistant_message_seq, last_event_id,
				stop_reason, error_code, error_message,
				created_at, started_at, completed_at, updated_at
			FROM session_runs
			WHERE id = ? AND user_id = ? LIMIT 1`,
			[runId, userId],
		);
		const rows = asRows(rowsRaw);
		return rows.length > 0 ? mapSessionRunRow(rows[0]) : undefined;
	}

	async markRunRunning(input: MarkRunRunningInput): Promise<boolean> {
		this.assertOpen();
		const now = input.now ?? new Date();
		const [resRaw] = await this.pool.execute(
			`UPDATE session_runs
			SET status = 'running', user_message_seq = ?, heartbeat_at = ?, lease_expires_at = ?,
				started_at = COALESCE(started_at, ?), updated_at = ?
			WHERE id = ? AND owner_instance_id = ? AND status IN ('queued', 'running')`,
			[input.userMessageSeq, now, input.leaseExpiresAt, now, now, input.runId, input.ownerInstanceId],
		);
		return (asHeader(resRaw).affectedRows ?? 0) === 1;
	}

	async renewRunLease(input: RenewRunLeaseInput): Promise<boolean> {
		this.assertOpen();
		const now = input.now ?? new Date();
		const [resRaw] = await this.pool.execute(
			`UPDATE session_runs
			SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
			WHERE id = ? AND owner_instance_id = ? AND status IN ('queued', 'running')`,
			[now, input.leaseExpiresAt, now, input.runId, input.ownerInstanceId],
		);
		return (asHeader(resRaw).affectedRows ?? 0) === 1;
	}

	async completeRun(input: CompleteSessionRunInput): Promise<boolean> {
		this.assertOpen();
		const now = input.now ?? new Date();
		const [resRaw] = await this.pool.execute(
			`UPDATE session_runs
			SET status = ?, assistant_message_seq = COALESCE(?, assistant_message_seq),
				stop_reason = ?, error_code = ?, error_message = ?,
				completed_at = ?, updated_at = ?
			WHERE id = ? AND owner_instance_id = ? AND status IN ('queued', 'running')`,
			[
				input.status,
				input.assistantMessageSeq ?? null,
				input.stopReason ?? null,
				input.errorCode ?? null,
				input.errorMessage ?? null,
				now,
				now,
				input.runId,
				input.ownerInstanceId,
			],
		);
		return (asHeader(resRaw).affectedRows ?? 0) === 1;
	}

	async appendRunEvent(input: AppendSessionRunEventInput): Promise<SessionRunEventRecord> {
		this.assertOpen();
		const now = input.now ?? new Date();
		const conn = await this.pool.getConnection();
		try {
			await conn.beginTransaction();
			const [runRowsRaw] = await conn.execute("SELECT last_event_id FROM session_runs WHERE id = ? FOR UPDATE", [
				input.runId,
			]);
			const runRows = asRows(runRowsRaw);
			if (runRows.length === 0) {
				await conn.rollback();
				throw new Error(`Run ${input.runId} not found`);
			}
			const currentLast = asNumber(runRows[0].last_event_id);
			const nextEventId = input.eventId ?? currentLast + 1;
			const [insertRaw] = await conn.execute(
				`INSERT INTO session_run_events (run_id, event_id, event_type, payload_json, created_at)
				VALUES (?, ?, ?, ?, ?)`,
				[input.runId, nextEventId, input.eventType, input.payloadJson, now],
			);
			await conn.execute(
				"UPDATE session_runs SET last_event_id = GREATEST(last_event_id, ?), updated_at = ? WHERE id = ?",
				[nextEventId, now, input.runId],
			);
			await conn.commit();
			return {
				id: asHeader(insertRaw).insertId ?? nextEventId,
				runId: input.runId,
				eventId: nextEventId,
				eventType: input.eventType,
				payloadJson: input.payloadJson,
				createdAt: now.toISOString(),
			};
		} catch (error) {
			try {
				await conn.rollback();
			} catch {}
			throw error;
		} finally {
			conn.release();
		}
	}

	async listRunEvents(runId: string, afterEventId: number, limit = 200): Promise<SessionRunEventRecord[]> {
		this.assertOpen();
		const cappedLimit = Math.min(Math.max(1, Math.trunc(limit)), 1000);
		const [rowsRaw] = await this.pool.execute(
			`SELECT id, run_id, event_id, event_type, payload_json, created_at
			FROM session_run_events
			WHERE run_id = ? AND event_id > ?
			ORDER BY event_id ASC
			LIMIT ${cappedLimit}`,
			[runId, Math.max(0, Math.trunc(afterEventId))],
		);
		return asRows(rowsRaw).map(mapSessionRunEventRow);
	}

	private async interruptRunTx(
		runId: string,
		now: Date,
		requireExpired: boolean,
	): Promise<SessionRunRecord | undefined> {
		const conn = await this.pool.getConnection();
		try {
			await conn.beginTransaction();
			const [rowsRaw] = await conn.execute(
				`SELECT id, session_id, user_id, request_id, input_content,
					status, owner_instance_id, heartbeat_at, lease_expires_at,
					user_message_seq, assistant_message_seq, last_event_id,
					stop_reason, error_code, error_message,
					created_at, started_at, completed_at, updated_at
				FROM session_runs WHERE id = ? FOR UPDATE`,
				[runId],
			);
			const rows = asRows(rowsRaw);
			if (rows.length === 0) {
				await conn.rollback();
				return undefined;
			}
			const existing = mapSessionRunRow(rows[0]);
			if (isTerminalRunStatus(existing.status)) {
				await conn.rollback();
				return undefined;
			}
			if (requireExpired) {
				const leaseMs = Date.parse(existing.leaseExpiresAt);
				if (Number.isFinite(leaseMs) && leaseMs > now.getTime()) {
					await conn.rollback();
					return undefined;
				}
			}
			const nextEventId = existing.lastEventId + 1;
			const errorCode = "INTERRUPTED";
			const errorMessage = "run interrupted by unexpected process exit";
			const stopReason = "interrupted";
			await conn.execute(
				`UPDATE session_runs
				SET status = 'interrupted', stop_reason = ?, error_code = ?, error_message = ?,
					last_event_id = ?, completed_at = ?, updated_at = ?
				WHERE id = ? AND status IN ('queued', 'running')`,
				[stopReason, errorCode, errorMessage, nextEventId, now, now, runId],
			);
			await conn.execute(
				`INSERT INTO session_run_events (run_id, event_id, event_type, payload_json, created_at)
				VALUES (?, ?, 'error', ?, ?)`,
				[
					runId,
					nextEventId,
					JSON.stringify({ code: errorCode, message: errorMessage, stop_reason: stopReason }),
					now,
				],
			);
			await conn.commit();
			const nowIso = now.toISOString();
			return {
				...existing,
				status: "interrupted",
				lastEventId: nextEventId,
				stopReason,
				errorCode,
				errorMessage,
				completedAt: nowIso,
				updatedAt: nowIso,
			};
		} catch (error) {
			try {
				await conn.rollback();
			} catch {}
			throw error;
		} finally {
			conn.release();
		}
	}

	async markRunInterruptedIfLeaseExpired(
		runId: string,
		now: Date = new Date(),
	): Promise<SessionRunRecord | undefined> {
		this.assertOpen();
		return await this.interruptRunTx(runId, now, true);
	}

	async markExpiredRunsInterrupted(
		now: Date = new Date(),
		options: { includeUnexpired?: boolean } = {},
	): Promise<SessionRunRecord[]> {
		this.assertOpen();
		const requireExpired = options.includeUnexpired !== true;
		const [rowsRaw] = requireExpired
			? await this.pool.execute(
					`SELECT id, lease_expires_at
					FROM session_runs
					WHERE status IN ('queued', 'running') AND lease_expires_at <= ?
					ORDER BY lease_expires_at ASC`,
					[now],
				)
			: await this.pool.query(
					`SELECT id, lease_expires_at
					FROM session_runs
					WHERE status IN ('queued', 'running')
					ORDER BY created_at ASC`,
				);
		const nowMs = now.getTime();
		const interrupted: SessionRunRecord[] = [];
		for (const row of asRows(rowsRaw)) {
			const id = asString(row.id);
			if (!id) continue;
			if (requireExpired) {
				const leaseMs = Date.parse(toIsoTimestamp(row.lease_expires_at));
				if (Number.isFinite(leaseMs) && leaseMs > nowMs) continue;
			}
			const updated = await this.interruptRunTx(id, now, requireExpired);
			if (updated) interrupted.push(updated);
		}
		return interrupted;
	}

	async analyzeTables(): Promise<void> {
		this.assertOpen();
		await this.pool.query("ANALYZE TABLE sessions, messages, idempotency_keys, session_runs, session_run_events");
	}

	async healthCheck(): Promise<SessionRepositoryHealth> {
		if (this.closed) {
			return { driver: "mysql", ok: false, detail: { reason: "closed" } };
		}
		try {
			await this.pool.query("SELECT 1 AS ok");
			return {
				driver: "mysql",
				ok: true,
				detail: { connectionLimit: this.connectionLimit, pool: this.getPoolMetrics() },
			};
		} catch (error) {
			return {
				driver: "mysql",
				ok: false,
				detail: {
					connectionLimit: this.connectionLimit,
					error: error instanceof Error ? error.message : String(error),
				},
			};
		}
	}

	async explainQuery(sql: string, params: MysqlParams = []): Promise<Array<Record<string, unknown>>> {
		this.assertOpen();
		const [rowsRaw] = await this.pool.query(`EXPLAIN ${sql}`, params);
		return asRows(rowsRaw);
	}

	async explainTreeQuery(sql: string, params: MysqlParams = []): Promise<string> {
		this.assertOpen();
		const [rowsRaw] = await this.pool.query(`EXPLAIN FORMAT=TREE ${sql}`, params);
		return asRows(rowsRaw)
			.map((row) => asString(row.EXPLAIN))
			.join("\n");
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		if (this.ownsPool) {
			await this.pool.end();
		}
	}
}
