import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPool, type PoolOptions } from "mysql2/promise";
import {
	type AppendMessageInput,
	type CreateSessionInput,
	type CursorPage,
	decodeMessageCursor,
	decodeSessionCursor,
	encodeMessageCursor,
	encodeSessionCursor,
	INTERRUPTED_MESSAGE_CONTENT,
	type MessageRecord,
	type MessageRole,
	normalizePageLimit,
	type ReconciledInterruptedSession,
	type SessionRecord,
	type SessionRepository,
	type SessionRepositoryHealth,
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
}

export interface MysqlPoolLike {
	execute(sql: string, values?: MysqlParams): Promise<[unknown, unknown]>;
	query(sql: string, values?: MysqlParams): Promise<[unknown, unknown]>;
	getConnection(): Promise<MysqlConnectionLike>;
	end(): Promise<void>;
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

function mapSessionRow(row: Record<string, unknown>): SessionRecord {
	return {
		id: asString(row.id),
		userId: asString(row.user_id),
		title: asString(row.title),
		modelProvider: asString(row.model_provider),
		modelId: asString(row.model_id),
		messageCount: asNumber(row.message_count),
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
	}

	private assertOpen(): void {
		if (this.closed) throw new Error("MysqlSessionRepository 已关闭");
	}

	async init(): Promise<void> {
		this.assertOpen();
		if (this.initialized) return;

		await this.pool.execute(`
			CREATE TABLE IF NOT EXISTS schema_migrations (
				version INT UNSIGNED NOT NULL,
				filename VARCHAR(255) NOT NULL,
				checksum CHAR(64) NOT NULL,
				applied_at DATETIME(3) NOT NULL,
				PRIMARY KEY (version)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
		`);

		const [appliedRaw] = await this.pool.query(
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

			const conn = await this.pool.getConnection();
			try {
				await conn.beginTransaction();
				for (const statement of splitSqlStatements(sql)) {
					await conn.query(statement);
				}
				await conn.execute(
					"INSERT INTO schema_migrations (version, filename, checksum, applied_at) VALUES (?, ?, ?, ?)",
					[version, filename, checksum, new Date()],
				);
				await conn.commit();
			} catch (error) {
				try {
					await conn.rollback();
				} catch {}
				throw error;
			} finally {
				conn.release();
			}
		}

		this.initialized = true;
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
				message_count, total_input_tokens, total_output_tokens, total_cost_usd,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?)`,
			[id, input.userId, title, modelProvider, modelId, now, now],
		);

		return {
			id,
			userId: input.userId,
			title,
			modelProvider,
			modelId,
			messageCount: 0,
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
				message_count, total_input_tokens, total_output_tokens, total_cost_usd,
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
						message_count, total_input_tokens, total_output_tokens, total_cost_usd,
						created_at, updated_at
					FROM sessions
					WHERE user_id = ? AND (updated_at < ? OR (updated_at = ? AND id < ?))
					ORDER BY updated_at DESC, id DESC
					LIMIT ${fetchLimit}`,
					[userId, new Date(cursor.updatedAt), new Date(cursor.updatedAt), cursor.id],
				)
			: await this.pool.execute(
					`SELECT id, user_id, title, model_provider, model_id,
						message_count, total_input_tokens, total_output_tokens, total_cost_usd,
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
				"SELECT id, message_count FROM sessions WHERE id = ? AND user_id = ? FOR UPDATE",
				[input.sessionId, input.userId],
			);
			const lockedRows = asRows(lockedRaw);
			if (lockedRows.length === 0) {
				await conn.rollback();
				return undefined;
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
					total_input_tokens = total_input_tokens + ?,
					total_output_tokens = total_output_tokens + ?,
					total_cost_usd = total_cost_usd + ?,
					updated_at = ?
				WHERE id = ? AND user_id = ?`,
				[nextSeq, inputTokens, outputTokens, costUsd, now, input.sessionId, input.userId],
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

	async reconcileInterruptedSessions(): Promise<ReconciledInterruptedSession[]> {
		this.assertOpen();
		const [candidatesRaw] = await this.pool.query(
			`SELECT s.id AS session_id, s.user_id
			FROM sessions s
			INNER JOIN messages m
				ON m.session_id = s.id AND m.seq = s.message_count
			WHERE s.message_count > 0 AND m.role = 'user'`,
		);
		const candidates = asRows(candidatesRaw);
		const reconciled: ReconciledInterruptedSession[] = [];

		for (const candidate of candidates) {
			const sessionId = asString(candidate.session_id);
			const userId = asString(candidate.user_id);
			if (!sessionId || !userId) continue;

			const conn = await this.pool.getConnection();
			try {
				await conn.beginTransaction();
				const [lockedRaw] = await conn.execute(
					"SELECT id, message_count FROM sessions WHERE id = ? AND user_id = ? FOR UPDATE",
					[sessionId, userId],
				);
				const locked = asRows(lockedRaw);
				if (locked.length === 0) {
					await conn.rollback();
					continue;
				}
				const currentCount = asNumber(locked[0].message_count);
				if (currentCount <= 0) {
					await conn.rollback();
					continue;
				}
				const [lastRaw] = await conn.execute(
					"SELECT seq, role, content, created_at, request_id, model_id FROM messages WHERE session_id = ? AND seq = ? LIMIT 1",
					[sessionId, currentCount],
				);
				const lastRows = asRows(lastRaw);
				if (lastRows.length === 0 || asString(lastRows[0].role) !== "user") {
					await conn.rollback();
					continue;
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
				await conn.execute("UPDATE sessions SET message_count = ?, updated_at = ? WHERE id = ? AND user_id = ?", [
					assistantSeq,
					now,
					sessionId,
					userId,
				]);
				await conn.commit();
				reconciled.push({
					sessionId,
					userId,
					userSeq: currentCount,
					userContent,
					userCreatedAt,
					assistantSeq,
					...(requestId ? { requestId } : {}),
				});
			} catch (error) {
				try {
					await conn.rollback();
				} catch {}
				throw error;
			} finally {
				conn.release();
			}
		}

		return reconciled;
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
				detail: { connectionLimit: this.connectionLimit },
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

	async analyzeTables(): Promise<void> {
		this.assertOpen();
		await this.pool.query("ANALYZE TABLE sessions, messages");
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		if (this.ownsPool) {
			await this.pool.end();
		}
	}
}
