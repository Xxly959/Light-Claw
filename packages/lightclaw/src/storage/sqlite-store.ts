import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { AuditRecord } from "../audit/query.js";
import type { InboxRecord, InboxStatus } from "../durable-inbox.js";
import { physicalPath } from "../goals/control.js";
import type { PolicyDecision } from "../policy/decide.js";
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

export interface StoredToolAuditInput {
	ts?: string;
	runId: string;
	channelId: string;
	toolCallId: string;
	toolName: string;
	capabilities: readonly string[];
	trust: string;
	decision: PolicyDecision;
	reason?: string;
	approvalId?: string;
	argsDigest: string;
	argsSummary: string;
	outcome: "ok" | "error" | "blocked" | "started";
	exitCode?: number;
	durationMs: number;
	errorClass?: string;
}

export interface SqliteAuditQuery {
	tool?: string;
	channel?: string;
	outcome?: string;
	decision?: string;
	since?: string;
	until?: string;
	limit?: number;
	offset?: number;
}

export interface SqliteAuditSummary {
	total: number;
	byOutcome: Record<string, number>;
	byDecision: Record<string, number>;
	topTools: Array<{ toolName: string; count: number }>;
	avgDurationMs: number;
}

export interface StoredRunEventInput {
	ts?: string;
	type: string;
	channelId: string;
	goalId?: string;
	attemptId?: string;
	cycle?: number;
	durationMs?: number;
	stopReason?: string;
	toolCalls?: number;
	toolErrors?: number;
	inputTokens?: number;
	outputTokens?: number;
	cost?: number;
	detail?: string;
}

export interface ChannelLeaseResult {
	acquired: boolean;
	fencingToken?: number;
	holder?: string;
	expiresAt?: number;
}

export interface ArchiveFileState {
	dev: number;
	ino: number;
	byteOffset: number;
	chunkCount: number;
}

export interface ArchiveChunkRow {
	chunkIndex: number;
	startHeader: string;
	endHeader: string;
	tokens: string;
	body: string;
}

export interface ArchiveFtsHit {
	sourceFile: string;
	chunkIndex: number;
	startHeader: string;
	endHeader: string;
	body: string;
	rank: number;
}

export interface SqliteStoreStats {
	dbPath: string;
	schemaVersion: number;
	journalMode: string;
	counts: {
		toolAuditEvents: number;
		runEvents: number;
		inboxLedger: number;
		channelLeases: number;
		archiveChunks: number;
	};
}

export interface SqliteControlStoreOptions {
	readOnly?: boolean;
	busyTimeoutMs?: number;
}

function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function asOptionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asOptionalNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const MIGRATIONS: ReadonlyArray<{ version: number; sql: string }> = [
	{
		version: 1,
		sql: `
CREATE TABLE IF NOT EXISTS tool_audit_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	ts TEXT NOT NULL,
	run_id TEXT NOT NULL,
	channel_id TEXT NOT NULL,
	tool_call_id TEXT NOT NULL,
	tool_name TEXT NOT NULL,
	capabilities_json TEXT NOT NULL,
	trust TEXT NOT NULL,
	decision TEXT NOT NULL,
	reason TEXT,
	approval_id TEXT,
	args_digest TEXT NOT NULL,
	args_summary TEXT NOT NULL,
	outcome TEXT NOT NULL,
	exit_code INTEGER,
	duration_ms INTEGER NOT NULL,
	error_class TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_channel_ts ON tool_audit_events (channel_id, ts);
CREATE INDEX IF NOT EXISTS idx_audit_tool_outcome ON tool_audit_events (tool_name, outcome);
CREATE INDEX IF NOT EXISTS idx_audit_decision_ts ON tool_audit_events (decision, ts);
CREATE INDEX IF NOT EXISTS idx_audit_run ON tool_audit_events (run_id);

CREATE TABLE IF NOT EXISTS run_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	ts TEXT NOT NULL,
	type TEXT NOT NULL,
	channel_id TEXT NOT NULL,
	goal_id TEXT,
	attempt_id TEXT,
	cycle INTEGER,
	duration_ms INTEGER,
	stop_reason TEXT,
	tool_calls INTEGER,
	tool_errors INTEGER,
	input_tokens INTEGER,
	output_tokens INTEGER,
	cost REAL,
	detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_channel_ts ON run_events (channel_id, ts);
CREATE INDEX IF NOT EXISTS idx_runs_type_ts ON run_events (type, ts);

CREATE TABLE IF NOT EXISTS inbox_ledger (
	id TEXT PRIMARY KEY,
	channel_id TEXT NOT NULL,
	status TEXT NOT NULL,
	revision INTEGER NOT NULL,
	admission_order INTEGER,
	fingerprint TEXT NOT NULL,
	accepted_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	attempts INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	detail TEXT,
	payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbox_status_order ON inbox_ledger (status, admission_order, accepted_at);
CREATE INDEX IF NOT EXISTS idx_inbox_channel_status ON inbox_ledger (channel_id, status);

CREATE TABLE IF NOT EXISTS channel_leases (
	channel_id TEXT PRIMARY KEY,
	owner_id TEXT NOT NULL,
	fencing_token INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	heartbeat_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS archive_files (
	channel_id TEXT NOT NULL,
	source_file TEXT NOT NULL,
	dev INTEGER NOT NULL,
	ino INTEGER NOT NULL,
	byte_offset INTEGER NOT NULL,
	chunk_count INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (channel_id, source_file)
);

CREATE TABLE IF NOT EXISTS archive_chunks (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	channel_id TEXT NOT NULL,
	source_file TEXT NOT NULL,
	chunk_index INTEGER NOT NULL,
	start_header TEXT NOT NULL,
	end_header TEXT NOT NULL,
	tokens TEXT NOT NULL,
	body TEXT NOT NULL,
	UNIQUE (channel_id, source_file, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_archive_chunks_channel ON archive_chunks (channel_id, source_file, chunk_index);

CREATE VIRTUAL TABLE IF NOT EXISTS archive_chunks_fts USING fts5(
	tokens,
	body UNINDEXED,
	content='archive_chunks',
	content_rowid='id',
	tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_archive_chunks_ai AFTER INSERT ON archive_chunks BEGIN
	INSERT INTO archive_chunks_fts (rowid, tokens, body) VALUES (new.id, new.tokens, new.body);
END;

CREATE TRIGGER IF NOT EXISTS trg_archive_chunks_ad AFTER DELETE ON archive_chunks BEGIN
	INSERT INTO archive_chunks_fts (archive_chunks_fts, rowid, tokens, body) VALUES ('delete', old.id, old.tokens, old.body);
END;

CREATE TRIGGER IF NOT EXISTS trg_archive_chunks_au AFTER UPDATE ON archive_chunks BEGIN
	INSERT INTO archive_chunks_fts (archive_chunks_fts, rowid, tokens, body) VALUES ('delete', old.id, old.tokens, old.body);
	INSERT INTO archive_chunks_fts (rowid, tokens, body) VALUES (new.id, new.tokens, new.body);
END;
`,
	},
	{
		version: 2,
		sql: `
CREATE TABLE IF NOT EXISTS sessions (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL,
	title TEXT NOT NULL DEFAULT '',
	model_provider TEXT NOT NULL DEFAULT '',
	model_id TEXT NOT NULL DEFAULT '',
	message_count INTEGER NOT NULL DEFAULT 0,
	total_input_tokens INTEGER NOT NULL DEFAULT 0,
	total_output_tokens INTEGER NOT NULL DEFAULT 0,
	total_cost_usd REAL NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_updated ON sessions (user_id, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	user_id TEXT NOT NULL,
	seq INTEGER NOT NULL,
	role TEXT NOT NULL,
	content TEXT NOT NULL,
	request_id TEXT,
	model_id TEXT,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	cost_usd REAL NOT NULL DEFAULT 0,
	stop_reason TEXT,
	created_at TEXT NOT NULL,
	UNIQUE (session_id, seq)
);
`,
	},
	{
		version: 3,
		sql: `
CREATE TABLE IF NOT EXISTS idempotency_keys (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	user_id TEXT NOT NULL,
	idempotency_key TEXT NOT NULL,
	session_id TEXT NOT NULL,
	request_hash TEXT NOT NULL,
	status TEXT NOT NULL,
	lease_owner TEXT,
	http_status INTEGER,
	response_json TEXT,
	lease_expires_at TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	UNIQUE (user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_keys (expires_at);
CREATE INDEX IF NOT EXISTS idx_idempotency_status_lease ON idempotency_keys (status, lease_expires_at);
`,
	},
	{
		version: 4,
		sql: `
ALTER TABLE sessions ADD COLUMN last_fencing_token INTEGER NOT NULL DEFAULT 0;
`,
	},
	{
		version: 5,
		sql: `
CREATE TABLE IF NOT EXISTS session_runs (
	id TEXT PRIMARY KEY,
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	user_id TEXT NOT NULL,
	request_id TEXT NOT NULL,
	input_content TEXT NOT NULL,
	status TEXT NOT NULL,
	owner_instance_id TEXT NOT NULL,
	heartbeat_at TEXT NOT NULL,
	lease_expires_at TEXT NOT NULL,
	user_message_seq INTEGER,
	assistant_message_seq INTEGER,
	last_event_id INTEGER NOT NULL DEFAULT 0,
	stop_reason TEXT,
	error_code TEXT,
	error_message TEXT,
	created_at TEXT NOT NULL,
	started_at TEXT,
	completed_at TEXT,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_runs_session_created ON session_runs (session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_runs_user_created ON session_runs (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_runs_status_lease ON session_runs (status, lease_expires_at);

CREATE TABLE IF NOT EXISTS session_run_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	run_id TEXT NOT NULL REFERENCES session_runs(id) ON DELETE CASCADE,
	event_id INTEGER NOT NULL,
	event_type TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	created_at TEXT NOT NULL,
	UNIQUE (run_id, event_id)
);
`,
	},
];

export class SqliteControlStore {
	private readonly db: DatabaseSync;
	private readonly readOnly: boolean;
	private closed = false;
	readonly dbPath: string;

	constructor(dbPath: string, options: SqliteControlStoreOptions = {}) {
		this.readOnly = options.readOnly === true;
		const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;

		if (dbPath === ":memory:") {
			if (this.readOnly) throw new Error("内存 SQLite 数据库不支持只读模式");
			this.dbPath = dbPath;
		} else {
			const parentDir = dirname(dbPath);
			if (!this.readOnly) {
				mkdirSync(parentDir, { recursive: true, mode: 0o700 });
			}
			const resolvedParent = physicalPath(parentDir);
			if (resolvedParent !== parentDir) {
				throw new Error(`SQLite 数据库父目录不能包含符号链接：${parentDir}`);
			}
			if (existsSync(dbPath)) {
				const stat = lstatSync(dbPath);
				if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
					throw new Error(`SQLite 数据库文件必须是单链接普通文件：${dbPath}`);
				}
			}
			this.dbPath = dbPath;
		}

		this.db = new DatabaseSync(this.dbPath, {
			readOnly: this.readOnly,
			timeout: busyTimeoutMs,
		});

		if (!this.readOnly) {
			if (this.dbPath !== ":memory:") {
				chmodSync(this.dbPath, 0o600);
			}
			this.db.exec(`
				PRAGMA journal_mode = WAL;
				PRAGMA synchronous = NORMAL;
				PRAGMA busy_timeout = ${busyTimeoutMs};
				PRAGMA foreign_keys = ON;
				PRAGMA temp_store = MEMORY;
			`);
			this.runMigrations();
		} else {
			this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
		}
	}

	private assertOpen(): void {
		if (this.closed) throw new Error("SqliteControlStore 已关闭");
	}

	private runMigrations(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS schema_migrations (
				version INTEGER PRIMARY KEY,
				applied_at TEXT NOT NULL
			);
		`);
		const row = this.db.prepare("SELECT COALESCE(MAX(version), 0) AS current_version FROM schema_migrations").get() as
			| { current_version?: number }
			| undefined;
		const currentVersion = asNumber(row?.current_version);
		const insertMigration = this.db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)");

		for (const migration of MIGRATIONS) {
			if (migration.version <= currentVersion) continue;
			this.db.exec("BEGIN IMMEDIATE;");
			try {
				this.db.exec(migration.sql);
				insertMigration.run(migration.version, new Date().toISOString());
				this.db.exec("COMMIT;");
			} catch (error) {
				try {
					this.db.exec("ROLLBACK;");
				} catch {}
				throw error;
			}
		}
	}

	private buildAuditWhere(filter: Omit<SqliteAuditQuery, "limit" | "offset">): {
		whereSql: string;
		params: SQLInputValue[];
	} {
		const clauses: string[] = [];
		const params: SQLInputValue[] = [];
		if (filter.tool) {
			clauses.push("tool_name = ?");
			params.push(filter.tool);
		}
		if (filter.channel) {
			clauses.push("channel_id = ?");
			params.push(filter.channel);
		}
		if (filter.outcome) {
			clauses.push("outcome = ?");
			params.push(filter.outcome);
		}
		if (filter.decision) {
			clauses.push("decision = ?");
			params.push(filter.decision);
		}
		if (filter.since) {
			clauses.push("ts >= ?");
			params.push(filter.since);
		}
		if (filter.until) {
			clauses.push("ts <= ?");
			params.push(filter.until);
		}
		return {
			whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
			params,
		};
	}

	insertToolAudit(event: StoredToolAuditInput): void {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		this.db
			.prepare(
				`INSERT INTO tool_audit_events (
					ts, run_id, channel_id, tool_call_id, tool_name, capabilities_json,
					trust, decision, reason, approval_id, args_digest, args_summary,
					outcome, exit_code, duration_ms, error_class
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				event.ts ?? new Date().toISOString(),
				event.runId,
				event.channelId,
				event.toolCallId,
				event.toolName,
				JSON.stringify([...event.capabilities]),
				event.trust,
				event.decision,
				event.reason ?? null,
				event.approvalId ?? null,
				event.argsDigest,
				event.argsSummary,
				event.outcome,
				event.exitCode ?? null,
				Math.max(0, Math.trunc(event.durationMs)),
				event.errorClass ?? null,
			);
	}

	queryToolAudit(filter: SqliteAuditQuery = {}): { records: AuditRecord[]; total: number } {
		this.assertOpen();
		const { whereSql, params } = this.buildAuditWhere(filter);
		const countRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM tool_audit_events ${whereSql}`).get(...params) as
			| { cnt?: number }
			| undefined;
		const total = asNumber(countRow?.cnt);

		const limit = filter.limit !== undefined ? Math.max(1, Math.trunc(filter.limit)) : undefined;
		const offset = filter.offset !== undefined ? Math.max(0, Math.trunc(filter.offset)) : 0;

		let rows: Array<Record<string, unknown>>;
		if (limit !== undefined) {
			rows = this.db
				.prepare(
					`SELECT ts, run_id, tool_call_id, channel_id, tool_name, decision, outcome,
						args_summary, reason, duration_ms, exit_code, error_class
					FROM tool_audit_events ${whereSql}
					ORDER BY id DESC
					LIMIT ? OFFSET ?`,
				)
				.all(...params, limit, offset) as Array<Record<string, unknown>>;
			rows.reverse();
		} else {
			rows = this.db
				.prepare(
					`SELECT ts, run_id, tool_call_id, channel_id, tool_name, decision, outcome,
						args_summary, reason, duration_ms, exit_code, error_class
					FROM tool_audit_events ${whereSql}
					ORDER BY id ASC`,
				)
				.all(...params) as Array<Record<string, unknown>>;
		}

		const records: AuditRecord[] = rows.map((row) => ({
			ts: asString(row.ts),
			...(asOptionalString(row.run_id) ? { runId: asOptionalString(row.run_id) } : {}),
			...(asOptionalString(row.tool_call_id) ? { toolCallId: asOptionalString(row.tool_call_id) } : {}),
			channelId: asString(row.channel_id),
			toolName: asString(row.tool_name),
			decision: asString(row.decision),
			outcome: asString(row.outcome),
			...(asOptionalString(row.args_summary) ? { argsSummary: asOptionalString(row.args_summary) } : {}),
			...(asOptionalString(row.reason) ? { reason: asOptionalString(row.reason) } : {}),
			...(asOptionalNumber(row.duration_ms) !== undefined ? { durationMs: asOptionalNumber(row.duration_ms) } : {}),
			...(asOptionalNumber(row.exit_code) !== undefined ? { exitCode: asOptionalNumber(row.exit_code) } : {}),
			...(asOptionalString(row.error_class) ? { errorClass: asOptionalString(row.error_class) } : {}),
		}));
		return { records, total };
	}

	summarizeToolAudit(filter: Omit<SqliteAuditQuery, "limit" | "offset"> = {}): SqliteAuditSummary {
		this.assertOpen();
		const { whereSql, params } = this.buildAuditWhere(filter);
		const agg = this.db
			.prepare(`SELECT COUNT(*) AS cnt, COALESCE(AVG(duration_ms), 0) AS avg_dur FROM tool_audit_events ${whereSql}`)
			.get(...params) as { cnt?: number; avg_dur?: number } | undefined;

		const outcomeRows = this.db
			.prepare(`SELECT outcome, COUNT(*) AS cnt FROM tool_audit_events ${whereSql} GROUP BY outcome`)
			.all(...params) as Array<{ outcome?: string; cnt?: number }>;
		const byOutcome: Record<string, number> = {};
		for (const row of outcomeRows) {
			if (row.outcome) byOutcome[row.outcome] = asNumber(row.cnt);
		}

		const decisionRows = this.db
			.prepare(`SELECT decision, COUNT(*) AS cnt FROM tool_audit_events ${whereSql} GROUP BY decision`)
			.all(...params) as Array<{ decision?: string; cnt?: number }>;
		const byDecision: Record<string, number> = {};
		for (const row of decisionRows) {
			if (row.decision) byDecision[row.decision] = asNumber(row.cnt);
		}

		const toolRows = this.db
			.prepare(
				`SELECT tool_name, COUNT(*) AS cnt FROM tool_audit_events ${whereSql} GROUP BY tool_name ORDER BY cnt DESC, tool_name ASC LIMIT 10`,
			)
			.all(...params) as Array<{ tool_name?: string; cnt?: number }>;
		const topTools = toolRows
			.filter((row) => typeof row.tool_name === "string")
			.map((row) => ({ toolName: row.tool_name!, count: asNumber(row.cnt) }));

		return {
			total: asNumber(agg?.cnt),
			byOutcome,
			byDecision,
			topTools,
			avgDurationMs: Number(asNumber(agg?.avg_dur).toFixed(2)),
		};
	}

	insertRunEvent(event: StoredRunEventInput): void {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		this.db
			.prepare(
				`INSERT INTO run_events (
					ts, type, channel_id, goal_id, attempt_id, cycle, duration_ms,
					stop_reason, tool_calls, tool_errors, input_tokens, output_tokens, cost, detail
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				event.ts ?? new Date().toISOString(),
				event.type,
				event.channelId,
				event.goalId ?? null,
				event.attemptId ?? null,
				event.cycle ?? null,
				event.durationMs ?? null,
				event.stopReason ?? null,
				event.toolCalls ?? null,
				event.toolErrors ?? null,
				event.inputTokens ?? null,
				event.outputTokens ?? null,
				event.cost ?? null,
				event.detail ?? null,
			);
	}

	upsertInboxRecord(record: InboxRecord): void {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		this.db
			.prepare(
				`INSERT INTO inbox_ledger (
					id, channel_id, status, revision, admission_order, fingerprint,
					accepted_at, expires_at, attempts, updated_at, detail, payload_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					status = excluded.status,
					revision = excluded.revision,
					admission_order = excluded.admission_order,
					expires_at = excluded.expires_at,
					attempts = excluded.attempts,
					updated_at = excluded.updated_at,
					detail = excluded.detail,
					payload_json = excluded.payload_json`,
			)
			.run(
				record.id,
				record.event.channel,
				record.status,
				record.revision ?? 0,
				record.admissionOrder ?? null,
				record.fingerprint,
				record.acceptedAt,
				record.expiresAt,
				record.attempts,
				Date.now(),
				record.detail ?? null,
				JSON.stringify(record),
			);
	}

	compareAndSwapInboxStatus(
		id: string,
		expectedRevision: number,
		nextStatus: InboxStatus,
		detail?: string,
	): { updated: boolean; currentRevision: number } {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const result = this.db
			.prepare(
				`UPDATE inbox_ledger
				SET status = ?, revision = revision + 1, updated_at = ?, detail = COALESCE(?, detail)
				WHERE id = ? AND revision = ?`,
			)
			.run(nextStatus, Date.now(), detail ?? null, id, expectedRevision);
		const row = this.db.prepare("SELECT revision FROM inbox_ledger WHERE id = ?").get(id) as
			| { revision?: number }
			| undefined;
		return {
			updated: result.changes === 1,
			currentRevision: row ? asNumber(row.revision) : -1,
		};
	}

	acquireChannelLease(
		channelId: string,
		ownerId: string,
		ttlMs: number,
		nowMs: number = Date.now(),
	): ChannelLeaseResult {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const expiresAt = nowMs + ttlMs;
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			const existing = this.db
				.prepare("SELECT owner_id, fencing_token, expires_at FROM channel_leases WHERE channel_id = ?")
				.get(channelId) as { owner_id?: string; fencing_token?: number; expires_at?: number } | undefined;

			if (!existing) {
				this.db
					.prepare(
						"INSERT INTO channel_leases (channel_id, owner_id, fencing_token, expires_at, heartbeat_at) VALUES (?, ?, 1, ?, ?)",
					)
					.run(channelId, ownerId, expiresAt, nowMs);
				this.db.exec("COMMIT;");
				return { acquired: true, fencingToken: 1, holder: ownerId, expiresAt };
			}

			const existingOwner = asString(existing.owner_id);
			const existingExpiry = asNumber(existing.expires_at);
			if (existingOwner !== ownerId && existingExpiry > nowMs) {
				this.db.exec("COMMIT;");
				return {
					acquired: false,
					holder: existingOwner,
					expiresAt: existingExpiry,
				};
			}

			const nextToken = asNumber(existing.fencing_token) + 1;
			this.db
				.prepare(
					"UPDATE channel_leases SET owner_id = ?, fencing_token = ?, expires_at = ?, heartbeat_at = ? WHERE channel_id = ?",
				)
				.run(ownerId, nextToken, expiresAt, nowMs, channelId);
			this.db.exec("COMMIT;");
			return { acquired: true, fencingToken: nextToken, holder: ownerId, expiresAt };
		} catch (error) {
			try {
				this.db.exec("ROLLBACK;");
			} catch {}
			throw error;
		}
	}

	renewChannelLease(
		channelId: string,
		ownerId: string,
		fencingToken: number,
		ttlMs: number,
		nowMs: number = Date.now(),
	): boolean {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const result = this.db
			.prepare(
				"UPDATE channel_leases SET expires_at = ?, heartbeat_at = ? WHERE channel_id = ? AND owner_id = ? AND fencing_token = ? AND expires_at > ?",
			)
			.run(nowMs + ttlMs, nowMs, channelId, ownerId, fencingToken, nowMs);
		return result.changes === 1;
	}

	releaseChannelLease(channelId: string, ownerId: string, fencingToken: number): boolean {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const result = this.db
			.prepare("DELETE FROM channel_leases WHERE channel_id = ? AND owner_id = ? AND fencing_token = ?")
			.run(channelId, ownerId, fencingToken);
		return result.changes === 1;
	}

	getArchiveFileState(channelId: string, sourceFile: string): ArchiveFileState | undefined {
		this.assertOpen();
		const row = this.db
			.prepare(
				"SELECT dev, ino, byte_offset, chunk_count FROM archive_files WHERE channel_id = ? AND source_file = ?",
			)
			.get(channelId, sourceFile) as
			| { dev?: number; ino?: number; byte_offset?: number; chunk_count?: number }
			| undefined;
		if (!row) return undefined;
		return {
			dev: asNumber(row.dev),
			ino: asNumber(row.ino),
			byteOffset: asNumber(row.byte_offset),
			chunkCount: asNumber(row.chunk_count),
		};
	}

	replaceArchiveFileChunks(
		channelId: string,
		sourceFile: string,
		state: ArchiveFileState,
		chunks: readonly ArchiveChunkRow[],
	): void {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			this.db
				.prepare("DELETE FROM archive_chunks WHERE channel_id = ? AND source_file = ?")
				.run(channelId, sourceFile);
			const insertChunk = this.db.prepare(
				`INSERT INTO archive_chunks (channel_id, source_file, chunk_index, start_header, end_header, tokens, body)
				VALUES (?, ?, ?, ?, ?, ?, ?)`,
			);
			for (const chunk of chunks) {
				insertChunk.run(
					channelId,
					sourceFile,
					chunk.chunkIndex,
					chunk.startHeader,
					chunk.endHeader,
					chunk.tokens,
					chunk.body,
				);
			}
			this.db
				.prepare(
					`INSERT INTO archive_files (channel_id, source_file, dev, ino, byte_offset, chunk_count, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(channel_id, source_file) DO UPDATE SET
						dev = excluded.dev,
						ino = excluded.ino,
						byte_offset = excluded.byte_offset,
						chunk_count = excluded.chunk_count,
						updated_at = excluded.updated_at`,
				)
				.run(channelId, sourceFile, state.dev, state.ino, state.byteOffset, state.chunkCount, Date.now());
			this.db.exec("COMMIT;");
		} catch (error) {
			try {
				this.db.exec("ROLLBACK;");
			} catch {}
			throw error;
		}
	}

	appendArchiveFileChunks(
		channelId: string,
		sourceFile: string,
		state: ArchiveFileState,
		chunks: readonly ArchiveChunkRow[],
	): void {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			const insertChunk = this.db.prepare(
				`INSERT INTO archive_chunks (channel_id, source_file, chunk_index, start_header, end_header, tokens, body)
				VALUES (?, ?, ?, ?, ?, ?, ?)`,
			);
			for (const chunk of chunks) {
				insertChunk.run(
					channelId,
					sourceFile,
					chunk.chunkIndex,
					chunk.startHeader,
					chunk.endHeader,
					chunk.tokens,
					chunk.body,
				);
			}
			this.db
				.prepare(
					`UPDATE archive_files
					SET dev = ?, ino = ?, byte_offset = ?, chunk_count = ?, updated_at = ?
					WHERE channel_id = ? AND source_file = ?`,
				)
				.run(state.dev, state.ino, state.byteOffset, state.chunkCount, Date.now(), channelId, sourceFile);
			this.db.exec("COMMIT;");
		} catch (error) {
			try {
				this.db.exec("ROLLBACK;");
			} catch {}
			throw error;
		}
	}

	searchArchiveFts(channelId: string, ftsMatchExpr: string, limit: number): ArchiveFtsHit[] {
		this.assertOpen();
		const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
		const rows = this.db
			.prepare(
				`SELECT c.source_file, c.chunk_index, c.start_header, c.end_header, c.body,
					bm25(archive_chunks_fts) AS rank
				FROM archive_chunks_fts
				JOIN archive_chunks c ON c.id = archive_chunks_fts.rowid
				WHERE c.channel_id = ? AND archive_chunks_fts MATCH ?
				ORDER BY rank ASC, c.chunk_index ASC
				LIMIT ?`,
			)
			.all(channelId, ftsMatchExpr, boundedLimit) as Array<Record<string, unknown>>;

		return rows.map((row) => ({
			sourceFile: asString(row.source_file),
			chunkIndex: asNumber(row.chunk_index),
			startHeader: asString(row.start_header),
			endHeader: asString(row.end_header),
			body: asString(row.body),
			rank: asNumber(row.rank),
		}));
	}

	private mapSessionRow(row: Record<string, unknown>): SessionRecord {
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
			createdAt: asString(row.created_at),
			updatedAt: asString(row.updated_at),
		};
	}

	private mapMessageRow(row: Record<string, unknown>): MessageRecord {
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
			createdAt: asString(row.created_at),
		};
	}

	private mapSessionRunRow(row: Record<string, unknown>): SessionRunRecord {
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
		return {
			id: asString(row.id),
			sessionId: asString(row.session_id),
			userId: asString(row.user_id),
			requestId: asString(row.request_id),
			inputContent: asString(row.input_content),
			status,
			ownerInstanceId: asString(row.owner_instance_id),
			heartbeatAt: asString(row.heartbeat_at),
			leaseExpiresAt: asString(row.lease_expires_at),
			...(userMsgSeq !== undefined ? { userMessageSeq: userMsgSeq } : {}),
			...(assistantMsgSeq !== undefined ? { assistantMessageSeq: assistantMsgSeq } : {}),
			lastEventId: asNumber(row.last_event_id),
			...(asOptionalString(row.stop_reason) ? { stopReason: asOptionalString(row.stop_reason) } : {}),
			...(asOptionalString(row.error_code) ? { errorCode: asOptionalString(row.error_code) } : {}),
			...(asOptionalString(row.error_message) ? { errorMessage: asOptionalString(row.error_message) } : {}),
			createdAt: asString(row.created_at),
			...(asOptionalString(row.started_at) ? { startedAt: asOptionalString(row.started_at) } : {}),
			...(asOptionalString(row.completed_at) ? { completedAt: asOptionalString(row.completed_at) } : {}),
			updatedAt: asString(row.updated_at),
		};
	}

	private mapSessionRunEventRow(row: Record<string, unknown>): SessionRunEventRecord {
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
			createdAt: asString(row.created_at),
		};
	}

	createSession(input: CreateSessionInput): SessionRecord {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const id = input.id?.trim() || randomUUID();
		const now = new Date().toISOString();
		const title = (input.title ?? "").trim().slice(0, 255);
		const modelProvider = (input.modelProvider ?? "").trim().slice(0, 64);
		const modelId = (input.modelId ?? "").trim().slice(0, 128);
		this.db
			.prepare(
				`INSERT INTO sessions (
					id, user_id, title, model_provider, model_id,
					message_count, last_fencing_token, total_input_tokens, total_output_tokens, total_cost_usd,
					created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?)`,
			)
			.run(id, input.userId, title, modelProvider, modelId, now, now);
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
			createdAt: now,
			updatedAt: now,
		};
	}

	getSessionForUser(sessionId: string, userId: string): SessionRecord | undefined {
		this.assertOpen();
		const row = this.db
			.prepare(
				`SELECT id, user_id, title, model_provider, model_id,
					message_count, last_fencing_token, total_input_tokens, total_output_tokens, total_cost_usd,
					created_at, updated_at
				FROM sessions
				WHERE id = ? AND user_id = ?
				LIMIT 1`,
			)
			.get(sessionId, userId) as Record<string, unknown> | undefined;
		return row ? this.mapSessionRow(row) : undefined;
	}

	listSessionsForUser(userId: string, options: { limit?: number; cursor?: string } = {}): CursorPage<SessionRecord> {
		this.assertOpen();
		const limit = normalizePageLimit(options.limit, 20, 100);
		const cursor = options.cursor ? decodeSessionCursor(options.cursor) : undefined;
		const fetchLimit = limit + 1;

		const rows = cursor
			? (this.db
					.prepare(
						`SELECT id, user_id, title, model_provider, model_id,
							message_count, last_fencing_token, total_input_tokens, total_output_tokens, total_cost_usd,
							created_at, updated_at
						FROM sessions
						WHERE user_id = ? AND (updated_at < ? OR (updated_at = ? AND id < ?))
						ORDER BY updated_at DESC, id DESC
						LIMIT ?`,
					)
					.all(userId, cursor.updatedAt, cursor.updatedAt, cursor.id, fetchLimit) as Array<
					Record<string, unknown>
				>)
			: (this.db
					.prepare(
						`SELECT id, user_id, title, model_provider, model_id,
							message_count, last_fencing_token, total_input_tokens, total_output_tokens, total_cost_usd,
							created_at, updated_at
						FROM sessions
						WHERE user_id = ?
						ORDER BY updated_at DESC, id DESC
						LIMIT ?`,
					)
					.all(userId, fetchLimit) as Array<Record<string, unknown>>);

		const mapped = rows.map((row) => this.mapSessionRow(row));
		const hasMore = mapped.length > limit;
		const items = hasMore ? mapped.slice(0, limit) : mapped;
		const last = items[items.length - 1];
		return {
			items,
			hasMore,
			...(hasMore && last ? { nextCursor: encodeSessionCursor(last) } : {}),
		};
	}

	appendSessionMessage(input: AppendMessageInput): MessageRecord | undefined {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const now = new Date().toISOString();
		const inputTokens = Math.max(0, Math.trunc(input.inputTokens ?? 0));
		const outputTokens = Math.max(0, Math.trunc(input.outputTokens ?? 0));
		const costUsd = Number(Math.max(0, input.costUsd ?? 0).toFixed(6));

		this.db.exec("BEGIN IMMEDIATE;");
		try {
			const sessionRow = this.db
				.prepare("SELECT id, message_count, last_fencing_token FROM sessions WHERE id = ? AND user_id = ? LIMIT 1")
				.get(input.sessionId, input.userId) as
				| { id?: string; message_count?: number; last_fencing_token?: number }
				| undefined;
			if (!sessionRow) {
				this.db.exec("ROLLBACK;");
				return undefined;
			}
			const currentFencingToken = asNumber(sessionRow.last_fencing_token);
			if (input.fencingToken !== undefined && input.fencingToken < currentFencingToken) {
				this.db.exec("ROLLBACK;");
				throw new StaleFencingTokenError(input.sessionId, input.fencingToken, currentFencingToken);
			}
			const nextSeq = asNumber(sessionRow.message_count) + 1;
			const insertResult = this.db
				.prepare(
					`INSERT INTO messages (
						session_id, user_id, seq, role, content,
						request_id, model_id, input_tokens, output_tokens, cost_usd,
						stop_reason, created_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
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
				);

			this.db
				.prepare(
					`UPDATE sessions
					SET message_count = ?,
						last_fencing_token = MAX(last_fencing_token, ?),
						total_input_tokens = total_input_tokens + ?,
						total_output_tokens = total_output_tokens + ?,
						total_cost_usd = total_cost_usd + ?,
						updated_at = ?
					WHERE id = ? AND user_id = ?`,
				)
				.run(
					nextSeq,
					input.fencingToken ?? 0,
					inputTokens,
					outputTokens,
					costUsd,
					now,
					input.sessionId,
					input.userId,
				);

			this.db.exec("COMMIT;");
			return {
				id: Number(insertResult.lastInsertRowid),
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
				createdAt: now,
			};
		} catch (error) {
			try {
				this.db.exec("ROLLBACK;");
			} catch {}
			throw error;
		}
	}

	listSessionMessagesForUser(
		sessionId: string,
		userId: string,
		options: { limit?: number; cursor?: string } = {},
	): CursorPage<MessageRecord> | undefined {
		this.assertOpen();
		const limit = normalizePageLimit(options.limit, 50, 200);
		const cursor = options.cursor ? decodeMessageCursor(options.cursor) : undefined;
		const session = this.getSessionForUser(sessionId, userId);
		if (!session) return undefined;

		const fetchLimit = limit + 1;
		const rows = cursor
			? (this.db
					.prepare(
						`SELECT id, session_id, user_id, seq, role, content,
							request_id, model_id, input_tokens, output_tokens, cost_usd,
							stop_reason, created_at
						FROM messages
						WHERE session_id = ? AND seq > ?
						ORDER BY seq ASC
						LIMIT ?`,
					)
					.all(sessionId, cursor.seq, fetchLimit) as Array<Record<string, unknown>>)
			: (this.db
					.prepare(
						`SELECT id, session_id, user_id, seq, role, content,
							request_id, model_id, input_tokens, output_tokens, cost_usd,
							stop_reason, created_at
						FROM messages
						WHERE session_id = ?
						ORDER BY seq ASC
						LIMIT ?`,
					)
					.all(sessionId, fetchLimit) as Array<Record<string, unknown>>);

		const mapped = rows.map((row) => this.mapMessageRow(row));
		const hasMore = mapped.length > limit;
		const items = hasMore ? mapped.slice(0, limit) : mapped;
		const last = items[items.length - 1];
		return {
			items,
			hasMore,
			...(hasMore && last ? { nextCursor: encodeMessageCursor(last) } : {}),
		};
	}

	deleteSessionForUser(sessionId: string, userId: string): boolean {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const result = this.db.prepare("DELETE FROM sessions WHERE id = ? AND user_id = ?").run(sessionId, userId);
		return result.changes === 1;
	}

	listInterruptedSessionCandidates(): InterruptedSessionCandidate[] {
		this.assertOpen();
		const rows = this.db
			.prepare(
				`SELECT s.id AS session_id, s.user_id
				FROM sessions s
				INNER JOIN messages m
					ON m.session_id = s.id AND m.seq = s.message_count
				WHERE s.message_count > 0 AND m.role = 'user'`,
			)
			.all() as Array<Record<string, unknown>>;
		return rows
			.map((row) => ({ sessionId: asString(row.session_id), userId: asString(row.user_id) }))
			.filter((row) => row.sessionId.length > 0 && row.userId.length > 0);
	}

	reconcileInterruptedSessionById(
		sessionId: string,
		userId: string,
		fencingToken?: number,
	): ReconciledInterruptedSession | undefined {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const now = new Date().toISOString();

		this.db.exec("BEGIN IMMEDIATE;");
		try {
			const sessionRow = this.db
				.prepare("SELECT id, message_count, last_fencing_token FROM sessions WHERE id = ? AND user_id = ? LIMIT 1")
				.get(sessionId, userId) as { id?: string; message_count?: number; last_fencing_token?: number } | undefined;
			if (!sessionRow) {
				this.db.exec("ROLLBACK;");
				return undefined;
			}
			const currentCount = asNumber(sessionRow.message_count);
			if (currentCount <= 0) {
				this.db.exec("ROLLBACK;");
				return undefined;
			}
			const currentFencingToken = asNumber(sessionRow.last_fencing_token);
			if (fencingToken !== undefined && fencingToken < currentFencingToken) {
				this.db.exec("ROLLBACK;");
				throw new StaleFencingTokenError(sessionId, fencingToken, currentFencingToken);
			}
			const lastRow = this.db
				.prepare(
					"SELECT seq, role, content, created_at, request_id, model_id FROM messages WHERE session_id = ? AND seq = ? LIMIT 1",
				)
				.get(sessionId, currentCount) as Record<string, unknown> | undefined;
			if (!lastRow || asString(lastRow.role) !== "user") {
				this.db.exec("ROLLBACK;");
				return undefined;
			}

			const assistantSeq = currentCount + 1;
			const userContent = asString(lastRow.content);
			const userCreatedAt = asString(lastRow.created_at);
			const requestId = asOptionalString(lastRow.request_id);
			const modelId = asOptionalString(lastRow.model_id);
			this.db
				.prepare(
					`INSERT INTO messages (
						session_id, user_id, seq, role, content,
						request_id, model_id, input_tokens, output_tokens, cost_usd,
						stop_reason, created_at
					) VALUES (?, ?, ?, 'assistant', ?, ?, ?, 0, 0, 0, 'interrupted', ?)`,
				)
				.run(sessionId, userId, assistantSeq, INTERRUPTED_MESSAGE_CONTENT, requestId ?? null, modelId ?? null, now);
			this.db
				.prepare(
					"UPDATE sessions SET message_count = ?, last_fencing_token = MAX(last_fencing_token, ?), updated_at = ? WHERE id = ? AND user_id = ?",
				)
				.run(assistantSeq, fencingToken ?? 0, now, sessionId, userId);
			this.db.prepare("DELETE FROM idempotency_keys WHERE session_id = ? AND status = 'in_progress'").run(sessionId);
			this.db.exec("COMMIT;");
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
				this.db.exec("ROLLBACK;");
			} catch {}
			throw error;
		}
	}

	purgeExpiredAndStaleIdempotencyKeys(now: Date = new Date()): number {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const nowIso = now.toISOString();
		const r1 = this.db.prepare("DELETE FROM idempotency_keys WHERE expires_at <= ?").run(nowIso);
		const r2 = this.db
			.prepare("DELETE FROM idempotency_keys WHERE status = 'in_progress' AND lease_expires_at <= ?")
			.run(nowIso);
		return Number(r1.changes) + Number(r2.changes);
	}

	reconcileInterruptedSessions(): ReconciledInterruptedSession[] {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const reconciled: ReconciledInterruptedSession[] = [];
		for (const candidate of this.listInterruptedSessionCandidates()) {
			const item = this.reconcileInterruptedSessionById(candidate.sessionId, candidate.userId);
			if (item) reconciled.push(item);
		}
		// 启动核对同步清理已过期与租约超时的 in_progress 幂等记录，保持与中断补偿语义一致。
		this.purgeExpiredAndStaleIdempotencyKeys();
		return reconciled;
	}

	beginIdempotency(input: BeginIdempotencyInput): BeginIdempotencyResult {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const now = input.now ?? new Date();
		const nowMs = now.getTime();
		const nowIso = now.toISOString();
		const leaseExpiresIso = new Date(nowMs + Math.max(100, input.leaseTtlMs)).toISOString();
		const expiresIso = new Date(nowMs + Math.max(100, input.recordTtlMs)).toISOString();

		this.db.exec("BEGIN IMMEDIATE;");
		try {
			const existing = this.db
				.prepare(
					`SELECT id, request_hash, status, http_status, response_json, lease_expires_at, expires_at
					FROM idempotency_keys
					WHERE user_id = ? AND idempotency_key = ?`,
				)
				.get(input.userId, input.idempotencyKey) as Record<string, unknown> | undefined;

			if (!existing) {
				this.db
					.prepare(
						`INSERT INTO idempotency_keys (
							user_id, idempotency_key, session_id, request_hash, status,
							lease_owner, http_status, response_json,
							lease_expires_at, expires_at, created_at, updated_at
						) VALUES (?, ?, ?, ?, 'in_progress', ?, NULL, NULL, ?, ?, ?, ?)`,
					)
					.run(
						input.userId,
						input.idempotencyKey,
						input.sessionId,
						input.requestHash,
						input.leaseOwner,
						leaseExpiresIso,
						expiresIso,
						nowIso,
						nowIso,
					);
				this.db.exec("COMMIT;");
				return { outcome: "acquired", takenOver: false };
			}

			const existingId = asNumber(existing.id);
			const existingExpiresMs = Date.parse(asString(existing.expires_at));
			if (Number.isFinite(existingExpiresMs) && existingExpiresMs <= nowMs) {
				this.db
					.prepare(
						`UPDATE idempotency_keys
						SET session_id = ?, request_hash = ?, status = 'in_progress', lease_owner = ?,
							http_status = NULL, response_json = NULL,
							lease_expires_at = ?, expires_at = ?, created_at = ?, updated_at = ?
						WHERE id = ?`,
					)
					.run(
						input.sessionId,
						input.requestHash,
						input.leaseOwner,
						leaseExpiresIso,
						expiresIso,
						nowIso,
						nowIso,
						existingId,
					);
				this.db.exec("COMMIT;");
				return { outcome: "acquired", takenOver: false };
			}

			if (asString(existing.request_hash) !== input.requestHash) {
				this.db.exec("COMMIT;");
				return { outcome: "mismatch" };
			}

			const status = asString(existing.status);
			if (status === "completed") {
				const httpStatus = asNumber(existing.http_status) || 200;
				const responseJson = asString(existing.response_json);
				this.db.exec("COMMIT;");
				return { outcome: "replay", httpStatus, responseJson };
			}

			const leaseExpiresAt = asString(existing.lease_expires_at);
			const leaseExpiresMs = Date.parse(leaseExpiresAt);
			if (Number.isFinite(leaseExpiresMs) && leaseExpiresMs > nowMs) {
				this.db.exec("COMMIT;");
				return { outcome: "in_progress", leaseExpiresAt };
			}

			this.db
				.prepare(
					`UPDATE idempotency_keys
					SET session_id = ?, lease_owner = ?, lease_expires_at = ?, expires_at = ?, updated_at = ?
					WHERE id = ?`,
				)
				.run(input.sessionId, input.leaseOwner, leaseExpiresIso, expiresIso, nowIso, existingId);
			this.db.exec("COMMIT;");
			return { outcome: "acquired", takenOver: true };
		} catch (error) {
			try {
				this.db.exec("ROLLBACK;");
			} catch {}
			throw error;
		}
	}

	renewIdempotencyLease(input: RenewIdempotencyLeaseInput): boolean {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const nowIso = (input.now ?? new Date()).toISOString();
		const res = this.db
			.prepare(
				`UPDATE idempotency_keys
				SET lease_expires_at = ?, updated_at = ?
				WHERE user_id = ? AND idempotency_key = ? AND status = 'in_progress' AND lease_owner = ?`,
			)
			.run(input.leaseExpiresAt.toISOString(), nowIso, input.userId, input.idempotencyKey, input.leaseOwner);
		return res.changes === 1;
	}

	completeIdempotency(input: CompleteIdempotencyInput): boolean {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const nowIso = (input.now ?? new Date()).toISOString();
		const res = this.db
			.prepare(
				`UPDATE idempotency_keys
				SET status = 'completed', http_status = ?, response_json = ?, expires_at = ?, updated_at = ?
				WHERE user_id = ? AND idempotency_key = ? AND status = 'in_progress' AND lease_owner = ?`,
			)
			.run(
				input.httpStatus,
				input.responseJson,
				input.expiresAt.toISOString(),
				nowIso,
				input.userId,
				input.idempotencyKey,
				input.leaseOwner,
			);
		return res.changes === 1;
	}

	releaseIdempotency(input: ReleaseIdempotencyInput): boolean {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const res = this.db
			.prepare(
				`DELETE FROM idempotency_keys
				WHERE user_id = ? AND idempotency_key = ? AND status = 'in_progress' AND lease_owner = ?`,
			)
			.run(input.userId, input.idempotencyKey, input.leaseOwner);
		return res.changes === 1;
	}

	purgeExpiredIdempotencyKeys(now: Date = new Date()): number {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const res = this.db.prepare("DELETE FROM idempotency_keys WHERE expires_at <= ?").run(now.toISOString());
		return Number(res.changes);
	}

	createRun(input: CreateSessionRunInput): SessionRunRecord {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const now = input.now ?? new Date();
		const nowIso = now.toISOString();
		const leaseExpiresIso = new Date(now.getTime() + Math.max(500, input.leaseTtlMs)).toISOString();
		const id = input.id?.trim() || randomUUID();
		this.db
			.prepare(
				`INSERT INTO session_runs (
					id, session_id, user_id, request_id, input_content,
					status, owner_instance_id, heartbeat_at, lease_expires_at,
					last_event_id, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, 0, ?, ?)`,
			)
			.run(
				id,
				input.sessionId,
				input.userId,
				input.requestId,
				input.inputContent,
				input.ownerInstanceId,
				nowIso,
				leaseExpiresIso,
				nowIso,
				nowIso,
			);
		return {
			id,
			sessionId: input.sessionId,
			userId: input.userId,
			requestId: input.requestId,
			inputContent: input.inputContent,
			status: "queued",
			ownerInstanceId: input.ownerInstanceId,
			heartbeatAt: nowIso,
			leaseExpiresAt: leaseExpiresIso,
			lastEventId: 0,
			createdAt: nowIso,
			updatedAt: nowIso,
		};
	}

	getRunForUser(runId: string, userId: string): SessionRunRecord | undefined {
		this.assertOpen();
		const row = this.db
			.prepare(
				`SELECT id, session_id, user_id, request_id, input_content,
					status, owner_instance_id, heartbeat_at, lease_expires_at,
					user_message_seq, assistant_message_seq, last_event_id,
					stop_reason, error_code, error_message,
					created_at, started_at, completed_at, updated_at
				FROM session_runs
				WHERE id = ? AND user_id = ? LIMIT 1`,
			)
			.get(runId, userId) as Record<string, unknown> | undefined;
		return row ? this.mapSessionRunRow(row) : undefined;
	}

	markRunRunning(input: MarkRunRunningInput): boolean {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const nowIso = (input.now ?? new Date()).toISOString();
		const res = this.db
			.prepare(
				`UPDATE session_runs
				SET status = 'running', user_message_seq = ?, heartbeat_at = ?, lease_expires_at = ?,
					started_at = COALESCE(started_at, ?), updated_at = ?
				WHERE id = ? AND owner_instance_id = ? AND status IN ('queued', 'running')`,
			)
			.run(
				input.userMessageSeq,
				nowIso,
				input.leaseExpiresAt.toISOString(),
				nowIso,
				nowIso,
				input.runId,
				input.ownerInstanceId,
			);
		return res.changes === 1;
	}

	renewRunLease(input: RenewRunLeaseInput): boolean {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const nowIso = (input.now ?? new Date()).toISOString();
		const res = this.db
			.prepare(
				`UPDATE session_runs
				SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
				WHERE id = ? AND owner_instance_id = ? AND status IN ('queued', 'running')`,
			)
			.run(nowIso, input.leaseExpiresAt.toISOString(), nowIso, input.runId, input.ownerInstanceId);
		return res.changes === 1;
	}

	completeRun(input: CompleteSessionRunInput): boolean {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const nowIso = (input.now ?? new Date()).toISOString();
		const res = this.db
			.prepare(
				`UPDATE session_runs
				SET status = ?, assistant_message_seq = COALESCE(?, assistant_message_seq),
					stop_reason = ?, error_code = ?, error_message = ?,
					completed_at = ?, updated_at = ?
				WHERE id = ? AND owner_instance_id = ? AND status IN ('queued', 'running')`,
			)
			.run(
				input.status,
				input.assistantMessageSeq ?? null,
				input.stopReason ?? null,
				input.errorCode ?? null,
				input.errorMessage ?? null,
				nowIso,
				nowIso,
				input.runId,
				input.ownerInstanceId,
			);
		return res.changes === 1;
	}

	appendRunEvent(input: AppendSessionRunEventInput): SessionRunEventRecord {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const nowIso = (input.now ?? new Date()).toISOString();
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			const runRow = this.db
				.prepare("SELECT last_event_id FROM session_runs WHERE id = ? LIMIT 1")
				.get(input.runId) as { last_event_id?: number } | undefined;
			if (!runRow) {
				this.db.exec("ROLLBACK;");
				throw new Error(`Run ${input.runId} not found`);
			}
			const currentLast = asNumber(runRow.last_event_id);
			const nextEventId = input.eventId ?? currentLast + 1;
			const insertRes = this.db
				.prepare(
					`INSERT INTO session_run_events (run_id, event_id, event_type, payload_json, created_at)
					VALUES (?, ?, ?, ?, ?)`,
				)
				.run(input.runId, nextEventId, input.eventType, input.payloadJson, nowIso);
			this.db
				.prepare("UPDATE session_runs SET last_event_id = MAX(last_event_id, ?), updated_at = ? WHERE id = ?")
				.run(nextEventId, nowIso, input.runId);
			this.db.exec("COMMIT;");
			return {
				id: Number(insertRes.lastInsertRowid),
				runId: input.runId,
				eventId: nextEventId,
				eventType: input.eventType,
				payloadJson: input.payloadJson,
				createdAt: nowIso,
			};
		} catch (error) {
			try {
				this.db.exec("ROLLBACK;");
			} catch {}
			throw error;
		}
	}

	listRunEvents(runId: string, afterEventId: number, limit = 200): SessionRunEventRecord[] {
		this.assertOpen();
		const cappedLimit = Math.min(Math.max(1, Math.trunc(limit)), 1000);
		const rows = this.db
			.prepare(
				`SELECT id, run_id, event_id, event_type, payload_json, created_at
				FROM session_run_events
				WHERE run_id = ? AND event_id > ?
				ORDER BY event_id ASC
				LIMIT ?`,
			)
			.all(runId, Math.max(0, Math.trunc(afterEventId)), cappedLimit) as Array<Record<string, unknown>>;
		return rows.map((row) => this.mapSessionRunEventRow(row));
	}

	private interruptRunTx(
		runId: string,
		nowMs: number,
		nowIso: string,
		requireExpired: boolean,
	): SessionRunRecord | undefined {
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			const row = this.db
				.prepare(
					`SELECT id, session_id, user_id, request_id, input_content,
						status, owner_instance_id, heartbeat_at, lease_expires_at,
						user_message_seq, assistant_message_seq, last_event_id,
						stop_reason, error_code, error_message,
						created_at, started_at, completed_at, updated_at
					FROM session_runs WHERE id = ? LIMIT 1`,
				)
				.get(runId) as Record<string, unknown> | undefined;
			if (!row) {
				this.db.exec("ROLLBACK;");
				return undefined;
			}
			const existing = this.mapSessionRunRow(row);
			if (isTerminalRunStatus(existing.status)) {
				this.db.exec("ROLLBACK;");
				return undefined;
			}
			if (requireExpired) {
				const leaseMs = Date.parse(existing.leaseExpiresAt);
				if (Number.isFinite(leaseMs) && leaseMs > nowMs) {
					this.db.exec("ROLLBACK;");
					return undefined;
				}
			}
			const nextEventId = existing.lastEventId + 1;
			const errorCode = "INTERRUPTED";
			const errorMessage = "run interrupted by unexpected process exit";
			const stopReason = "interrupted";
			this.db
				.prepare(
					`UPDATE session_runs
					SET status = 'interrupted', stop_reason = ?, error_code = ?, error_message = ?,
						last_event_id = ?, completed_at = ?, updated_at = ?
					WHERE id = ? AND status IN ('queued', 'running')`,
				)
				.run(stopReason, errorCode, errorMessage, nextEventId, nowIso, nowIso, runId);
			this.db
				.prepare(
					`INSERT INTO session_run_events (run_id, event_id, event_type, payload_json, created_at)
					VALUES (?, ?, 'error', ?, ?)`,
				)
				.run(
					runId,
					nextEventId,
					JSON.stringify({ code: errorCode, message: errorMessage, stop_reason: stopReason }),
					nowIso,
				);
			this.db.exec("COMMIT;");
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
				this.db.exec("ROLLBACK;");
			} catch {}
			throw error;
		}
	}

	markRunInterruptedIfLeaseExpired(runId: string, now: Date = new Date()): SessionRunRecord | undefined {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		return this.interruptRunTx(runId, now.getTime(), now.toISOString(), true);
	}

	markExpiredRunsInterrupted(
		now: Date = new Date(),
		options: { includeUnexpired?: boolean } = {},
	): SessionRunRecord[] {
		this.assertOpen();
		if (this.readOnly) throw new Error("只读 SqliteControlStore 不允许写入");
		const nowMs = now.getTime();
		const nowIso = now.toISOString();
		const requireExpired = options.includeUnexpired !== true;
		const rows = (
			requireExpired
				? this.db
						.prepare(
							`SELECT id, lease_expires_at
							FROM session_runs
							WHERE status IN ('queued', 'running') AND lease_expires_at <= ?
							ORDER BY lease_expires_at ASC`,
						)
						.all(nowIso)
				: this.db
						.prepare(
							`SELECT id, lease_expires_at
							FROM session_runs
							WHERE status IN ('queued', 'running')
							ORDER BY created_at ASC`,
						)
						.all()
		) as Array<Record<string, unknown>>;
		const interrupted: SessionRunRecord[] = [];
		for (const row of rows) {
			const id = asString(row.id);
			if (!id) continue;
			if (requireExpired) {
				const leaseMs = Date.parse(asString(row.lease_expires_at));
				if (Number.isFinite(leaseMs) && leaseMs > nowMs) continue;
			}
			const updated = this.interruptRunTx(id, nowMs, nowIso, requireExpired);
			if (updated) interrupted.push(updated);
		}
		return interrupted;
	}

	explainQueryPlan(sql: string, ...params: SQLInputValue[]): Array<{ id: number; parent: number; detail: string }> {
		this.assertOpen();
		const rows = this.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			id: asNumber(row.id),
			parent: asNumber(row.parent),
			detail: asString(row.detail),
		}));
	}

	get isClosed(): boolean {
		return this.closed;
	}

	stats(): SqliteStoreStats {
		this.assertOpen();
		const versionRow = this.db
			.prepare("SELECT COALESCE(MAX(version), 0) AS current_version FROM schema_migrations")
			.get() as { current_version?: number } | undefined;
		const journalRow = this.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
		const countTable = (table: string): number => {
			const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt?: number } | undefined;
			return asNumber(row?.cnt);
		};
		return {
			dbPath: this.dbPath,
			schemaVersion: asNumber(versionRow?.current_version),
			journalMode: asString(journalRow?.journal_mode) || "unknown",
			counts: {
				toolAuditEvents: countTable("tool_audit_events"),
				runEvents: countTable("run_events"),
				inboxLedger: countTable("inbox_ledger"),
				channelLeases: countTable("channel_leases"),
				archiveChunks: countTable("archive_chunks"),
			},
		};
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.db.close();
	}
}

export class SqliteSessionRepository implements SessionRepository {
	readonly driver = "sqlite" as const;

	constructor(
		private readonly store: SqliteControlStore,
		private readonly ownsStore = false,
	) {}

	async init(): Promise<void> {
		this.store.stats();
	}

	async createSession(input: CreateSessionInput): Promise<SessionRecord> {
		return this.store.createSession(input);
	}

	async getSessionForUser(sessionId: string, userId: string): Promise<SessionRecord | undefined> {
		return this.store.getSessionForUser(sessionId, userId);
	}

	async listSessionsForUser(
		userId: string,
		options?: { limit?: number; cursor?: string },
	): Promise<CursorPage<SessionRecord>> {
		return this.store.listSessionsForUser(userId, options);
	}

	async appendMessage(input: AppendMessageInput): Promise<MessageRecord | undefined> {
		return this.store.appendSessionMessage(input);
	}

	async listMessagesForUser(
		sessionId: string,
		userId: string,
		options?: { limit?: number; cursor?: string },
	): Promise<CursorPage<MessageRecord> | undefined> {
		return this.store.listSessionMessagesForUser(sessionId, userId, options);
	}

	async deleteSessionForUser(sessionId: string, userId: string): Promise<boolean> {
		return this.store.deleteSessionForUser(sessionId, userId);
	}

	async beginIdempotency(input: BeginIdempotencyInput): Promise<BeginIdempotencyResult> {
		return this.store.beginIdempotency(input);
	}

	async renewIdempotencyLease(input: RenewIdempotencyLeaseInput): Promise<boolean> {
		return this.store.renewIdempotencyLease(input);
	}

	async completeIdempotency(input: CompleteIdempotencyInput): Promise<boolean> {
		return this.store.completeIdempotency(input);
	}

	async releaseIdempotency(input: ReleaseIdempotencyInput): Promise<boolean> {
		return this.store.releaseIdempotency(input);
	}

	async purgeExpiredIdempotencyKeys(now?: Date): Promise<number> {
		return this.store.purgeExpiredIdempotencyKeys(now);
	}

	async purgeExpiredAndStaleIdempotencyKeys(now?: Date): Promise<number> {
		return this.store.purgeExpiredAndStaleIdempotencyKeys(now);
	}

	async listInterruptedSessionCandidates(): Promise<InterruptedSessionCandidate[]> {
		return this.store.listInterruptedSessionCandidates();
	}

	async reconcileInterruptedSessionById(
		sessionId: string,
		userId: string,
		fencingToken?: number,
	): Promise<ReconciledInterruptedSession | undefined> {
		return this.store.reconcileInterruptedSessionById(sessionId, userId, fencingToken);
	}

	async reconcileInterruptedSessions(): Promise<ReconciledInterruptedSession[]> {
		return this.store.reconcileInterruptedSessions();
	}

	async createRun(input: CreateSessionRunInput): Promise<SessionRunRecord> {
		return this.store.createRun(input);
	}

	async getRunForUser(runId: string, userId: string): Promise<SessionRunRecord | undefined> {
		return this.store.getRunForUser(runId, userId);
	}

	async markRunRunning(input: MarkRunRunningInput): Promise<boolean> {
		return this.store.markRunRunning(input);
	}

	async renewRunLease(input: RenewRunLeaseInput): Promise<boolean> {
		return this.store.renewRunLease(input);
	}

	async completeRun(input: CompleteSessionRunInput): Promise<boolean> {
		return this.store.completeRun(input);
	}

	async appendRunEvent(input: AppendSessionRunEventInput): Promise<SessionRunEventRecord> {
		return this.store.appendRunEvent(input);
	}

	async listRunEvents(runId: string, afterEventId: number, limit?: number): Promise<SessionRunEventRecord[]> {
		return this.store.listRunEvents(runId, afterEventId, limit);
	}

	async markRunInterruptedIfLeaseExpired(runId: string, now?: Date): Promise<SessionRunRecord | undefined> {
		return this.store.markRunInterruptedIfLeaseExpired(runId, now);
	}

	async markExpiredRunsInterrupted(now?: Date, options?: { includeUnexpired?: boolean }): Promise<SessionRunRecord[]> {
		return this.store.markExpiredRunsInterrupted(now, options);
	}

	async healthCheck(): Promise<SessionRepositoryHealth> {
		if (this.store.isClosed) {
			return { driver: "sqlite", ok: false, detail: { reason: "closed" } };
		}
		try {
			const stats = this.store.stats();
			return {
				driver: "sqlite",
				ok: true,
				detail: { schemaVersion: stats.schemaVersion, journalMode: stats.journalMode },
			};
		} catch (error) {
			return {
				driver: "sqlite",
				ok: false,
				detail: { error: error instanceof Error ? error.message : String(error) },
			};
		}
	}

	async close(): Promise<void> {
		if (this.ownsStore) {
			this.store.close();
		}
	}
}
