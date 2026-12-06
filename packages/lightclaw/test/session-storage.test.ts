import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createSessionRepository } from "../src/storage/factory.js";
import {
	buildMysqlPoolOptions,
	type MysqlConnectionLike,
	type MysqlParams,
	type MysqlPoolLike,
	MysqlSessionRepository,
} from "../src/storage/mysql-store.js";
import {
	INTERRUPTED_MESSAGE_CONTENT,
	InvalidCursorError,
	StaleFencingTokenError,
} from "../src/storage/session-repository.js";
import { SqliteControlStore, SqliteSessionRepository } from "../src/storage/sqlite-store.js";

const roots: string[] = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-session-store-"));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("SqliteSessionRepository 持久化、游标分页与级联删除", () => {
	it("支持会话与消息 CRUD、跨用户隔离、游标分页、累计计费及级联删除", async () => {
		const root = tempRoot();
		const controlDir = join(root, "control");
		const repo = createSessionRepository({ driver: "sqlite", controlDir });
		await repo.init();

		const created: string[] = [];
		for (let idx = 0; idx < 5; idx++) {
			const session = await repo.createSession({
				userId: "alice",
				title: `Session ${idx}`,
				modelProvider: "faux",
				modelId: "faux-1",
			});
			created.push(session.id);
		}

		// Bob 的会话与 Alice 完全隔离
		const bobSession = await repo.createSession({
			userId: "bob",
			title: "Bob Private",
			modelProvider: "faux",
			modelId: "faux-1",
		});

		expect(await repo.getSessionForUser(created[0], "bob")).toBeUndefined();
		expect(
			await repo.appendMessage({ sessionId: created[0], userId: "bob", role: "user", content: "hijack" }),
		).toBeUndefined();
		expect(await repo.listMessagesForUser(created[0], "bob")).toBeUndefined();
		expect(await repo.deleteSessionForUser(created[0], "bob")).toBe(false);

		// 游标分页遍历 Alice 的 5 个会话（每页 2 条，无 OFFSET）
		const seenIds: string[] = [];
		let cursor: string | undefined;
		let pageCount = 0;
		do {
			const page = await repo.listSessionsForUser("alice", { limit: 2, cursor });
			seenIds.push(...page.items.map((item) => item.id));
			cursor = page.nextCursor;
			pageCount++;
		} while (cursor);

		expect(pageCount).toBe(3);
		expect(seenIds).toHaveLength(5);
		expect(new Set(seenIds)).toEqual(new Set(created));
		expect(seenIds).not.toContain(bobSession.id);

		// 非法游标应抛 InvalidCursorError
		await expect(repo.listSessionsForUser("alice", { cursor: "not-base64-json" })).rejects.toThrow(
			InvalidCursorError,
		);

		// 追加 5 条消息并校验 seq 递增与成本汇总
		const targetId = created[0];
		for (let seq = 1; seq <= 5; seq++) {
			const appended = await repo.appendMessage({
				sessionId: targetId,
				userId: "alice",
				role: seq % 2 === 1 ? "user" : "assistant",
				content: `msg-${seq}`,
				requestId: `req-${seq}`,
				modelId: "faux-1",
				inputTokens: 10,
				outputTokens: 5,
				costUsd: 0.001,
				stopReason: seq % 2 === 0 ? "stop" : undefined,
			});
			expect(appended?.seq).toBe(seq);
		}

		const updatedSession = await repo.getSessionForUser(targetId, "alice");
		expect(updatedSession).toMatchObject({
			messageCount: 5,
			totalInputTokens: 50,
			totalOutputTokens: 25,
			totalCostUsd: 0.005,
		});

		// 消息游标分页
		const p1 = await repo.listMessagesForUser(targetId, "alice", { limit: 2 });
		expect(p1?.hasMore).toBe(true);
		expect(p1?.items.map((m) => m.seq)).toEqual([1, 2]);
		const p2 = await repo.listMessagesForUser(targetId, "alice", { limit: 2, cursor: p1?.nextCursor });
		expect(p2?.hasMore).toBe(true);
		expect(p2?.items.map((m) => m.seq)).toEqual([3, 4]);
		const p3 = await repo.listMessagesForUser(targetId, "alice", { limit: 2, cursor: p2?.nextCursor });
		expect(p3?.hasMore).toBe(false);
		expect(p3?.nextCursor).toBeUndefined();
		expect(p3?.items.map((m) => m.seq)).toEqual([5]);

		// 级联删除后再次查询与删除应失败
		expect(await repo.deleteSessionForUser(targetId, "alice")).toBe(true);
		expect(await repo.getSessionForUser(targetId, "alice")).toBeUndefined();
		expect(await repo.deleteSessionForUser(targetId, "alice")).toBe(false);

		const health = await repo.healthCheck();
		expect(health).toMatchObject({ driver: "sqlite", ok: true });
		await repo.close();
	});

	it("reconcileInterruptedSessions 为悬空 user 消息幂等补写 stop_reason=interrupted 助手记录", async () => {
		const store = new SqliteControlStore(":memory:");
		const repo = new SqliteSessionRepository(store);
		await repo.init();

		const doneSession = await repo.createSession({ userId: "alice", title: "done" });
		await repo.appendMessage({ sessionId: doneSession.id, userId: "alice", role: "user", content: "q1" });
		await repo.appendMessage({
			sessionId: doneSession.id,
			userId: "alice",
			role: "assistant",
			content: "a1",
			stopReason: "stop",
		});

		const crashSession = await repo.createSession({ userId: "alice", title: "crashed" });
		await repo.appendMessage({
			sessionId: crashSession.id,
			userId: "alice",
			role: "user",
			content: "dangling turn",
			requestId: "req-crash-1",
			modelId: "faux-1",
		});

		const reconciled = await repo.reconcileInterruptedSessions();
		expect(reconciled).toHaveLength(1);
		expect(reconciled[0]).toMatchObject({
			sessionId: crashSession.id,
			userId: "alice",
			userSeq: 1,
			userContent: "dangling turn",
			assistantSeq: 2,
			requestId: "req-crash-1",
		});

		const updated = await repo.getSessionForUser(crashSession.id, "alice");
		expect(updated?.messageCount).toBe(2);
		const msgs = await repo.listMessagesForUser(crashSession.id, "alice");
		expect(msgs?.items.map((m) => `${m.seq}:${m.role}:${m.stopReason ?? ""}`)).toEqual([
			"1:user:",
			"2:assistant:interrupted",
		]);
		expect(msgs?.items[1].content).toBe(INTERRUPTED_MESSAGE_CONTENT);

		// 幂等性：再次执行与已完成会话均不应新增记录
		expect(await repo.reconcileInterruptedSessions()).toEqual([]);
		expect((await repo.getSessionForUser(doneSession.id, "alice"))?.messageCount).toBe(2);
		store.close();
	});

	it("SQLite 核心查询均命中索引而非全表扫描", async () => {
		const store = new SqliteControlStore(":memory:");
		const repo = new SqliteSessionRepository(store);
		const s = await repo.createSession({ userId: "alice", title: "idx" });
		await repo.appendMessage({ sessionId: s.id, userId: "alice", role: "user", content: "hi" });

		const listSessionsPlan = store.explainQueryPlan(
			"SELECT id FROM sessions WHERE user_id = ? AND (updated_at < ? OR (updated_at = ? AND id < ?)) ORDER BY updated_at DESC, id DESC LIMIT 21",
			"alice",
			"2099-01-01T00:00:00.000Z",
			"2099-01-01T00:00:00.000Z",
			"z",
		);
		expect(listSessionsPlan.some((row) => row.detail.includes("idx_sessions_user_updated"))).toBe(true);

		const listMessagesPlan = store.explainQueryPlan(
			"SELECT id, seq FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT 51",
			s.id,
			0,
		);
		expect(listMessagesPlan.some((row) => row.detail.includes("sqlite_autoindex_messages_1"))).toBe(true);
		store.close();
	});
});

interface RecordedOp {
	op: string;
	sql?: string;
	params?: MysqlParams;
}

function createFakeMysqlPool(
	options: {
		appliedMigrations?: Array<{ version: number; checksum: string }>;
		lockedSessionRow?: Array<{ id: string; message_count: number; last_fencing_token?: number }>;
		sessionRow?: Array<Record<string, unknown>>;
		sessionListRows?: Array<Record<string, unknown>>;
		messageListRows?: Array<Record<string, unknown>>;
		danglingCandidates?: Array<{ session_id: string; user_id: string }>;
		lastMessageRow?: Array<Record<string, unknown>>;
		runRow?: Array<Record<string, unknown>>;
		lockedRunRow?: Array<Record<string, unknown>>;
		runEventRows?: Array<Record<string, unknown>>;
		affectedRows?: number;
		pingError?: Error;
		throwOnInsert?: boolean;
	} = {},
): { pool: MysqlPoolLike; ops: RecordedOp[] } {
	const ops: RecordedOp[] = [];
	const applied = [...(options.appliedMigrations ?? [])];

	const runSql = async (sql: string, params?: MysqlParams): Promise<[unknown, unknown]> => {
		ops.push({ op: "sql", sql, params });
		const normalized = sql.replace(/\s+/g, " ").trim();
		if (normalized.startsWith("SELECT GET_LOCK(")) {
			return [[{ acquired: 1 }], []];
		}
		if (normalized.startsWith("SELECT RELEASE_LOCK(")) {
			return [[{ released: 1 }], []];
		}
		if (normalized.startsWith("SELECT version, checksum FROM schema_migrations")) {
			return [applied, []];
		}
		if (normalized.startsWith("INSERT INTO schema_migrations") && params) {
			applied.push({ version: Number(params[0]), checksum: String(params[2]) });
			return [{ affectedRows: 1 }, []];
		}
		if (normalized.startsWith("SELECT s.id AS session_id, s.user_id FROM sessions s INNER JOIN messages m")) {
			return [options.danglingCandidates ?? [], []];
		}
		if (normalized.startsWith("SELECT last_event_id FROM session_runs WHERE id = ? FOR UPDATE")) {
			return [options.lockedRunRow ?? [], []];
		}
		if (normalized.includes("FROM session_runs WHERE id = ? FOR UPDATE")) {
			return [options.lockedRunRow ?? [], []];
		}
		if (normalized.includes("FROM session_runs WHERE id = ? AND user_id = ?")) {
			return [options.runRow ?? [], []];
		}
		if (normalized.includes("FROM session_run_events WHERE run_id = ?")) {
			return [options.runEventRows ?? [], []];
		}
		if (normalized.includes("FOR UPDATE")) {
			return [options.lockedSessionRow ?? [], []];
		}
		if (normalized.startsWith("SELECT seq, role, content, created_at")) {
			return [options.lastMessageRow ?? [], []];
		}
		if (normalized.startsWith("INSERT INTO session_run_events")) {
			return [{ insertId: 7, affectedRows: 1 }, []];
		}
		if (normalized.startsWith("INSERT INTO messages")) {
			if (options.throwOnInsert) throw new Error("simulated insert failure");
			return [{ insertId: 42, affectedRows: 1 }, []];
		}
		if (normalized.startsWith("DELETE FROM sessions")) {
			return [{ affectedRows: options.affectedRows ?? 1 }, []];
		}
		if (normalized.startsWith("SELECT 1")) {
			if (options.pingError) throw options.pingError;
			return [[{ ok: 1 }], []];
		}
		if (normalized.includes("FROM sessions WHERE id = ? AND user_id = ?")) {
			return [options.sessionRow ?? [], []];
		}
		if (normalized.includes("FROM sessions WHERE user_id = ?")) {
			return [options.sessionListRows ?? [], []];
		}
		if (normalized.includes("FROM messages WHERE session_id = ?")) {
			return [options.messageListRows ?? [], []];
		}
		return [{ affectedRows: 1 }, []];
	};

	const conn: MysqlConnectionLike = {
		execute: (sql, params) => runSql(sql, params),
		query: (sql, params) => runSql(sql, params),
		beginTransaction: async () => {
			ops.push({ op: "begin" });
		},
		commit: async () => {
			ops.push({ op: "commit" });
		},
		rollback: async () => {
			ops.push({ op: "rollback" });
		},
		release: () => {
			ops.push({ op: "release" });
		},
	};

	const pool: MysqlPoolLike = {
		execute: (sql, params) => runSql(sql, params),
		query: (sql, params) => runSql(sql, params),
		getConnection: async () => {
			ops.push({ op: "getConnection" });
			return conn;
		},
		end: async () => {
			ops.push({ op: "end" });
		},
	};
	return { pool, ops };
}

describe("MysqlSessionRepository 连接池、迁移与 FOR UPDATE 事务逻辑", () => {
	it("buildMysqlPoolOptions 支持 URL 与参数化连接池配置", () => {
		const fromUrl = buildMysqlPoolOptions({ url: "mysql://u:p@db:3306/lightclaw", connectionLimit: 24 });
		expect(fromUrl).toMatchObject({
			uri: "mysql://u:p@db:3306/lightclaw",
			connectionLimit: 24,
			waitForConnections: true,
			timezone: "Z",
			decimalNumbers: true,
		});

		const fromFields = buildMysqlPoolOptions({ host: "127.0.0.1", port: 13306, user: "root", database: "lc" });
		expect(fromFields).toMatchObject({ host: "127.0.0.1", port: 13306, user: "root", database: "lc" });
	});

	it("init 幂等执行迁移并校验 SHA-256 校验和", async () => {
		const migrationDir = fileURLToPath(new URL("../migrations/mysql", import.meta.url));
		const fake = createFakeMysqlPool();
		const repo = new MysqlSessionRepository({ pool: fake.pool, migrationsDir: migrationDir });

		await repo.init();
		// 第二次 init 被 initialized 短路，即使再新建仓库读取同一已应用表也应幂等跳过 DDL
		const repo2 = new MysqlSessionRepository({ pool: fake.pool, migrationsDir: migrationDir });
		await repo2.init();
		const ddlCount = fake.ops.filter((o) => o.sql?.includes("CREATE TABLE IF NOT EXISTS sessions")).length;
		expect(ddlCount).toBe(1);

		// 修改临时迁移内容后，checksum 校验失败应拒绝启动
		const tamperedDir = tempRoot();
		const origSql = readFileSync(join(migrationDir, "001_sessions_messages.sql"), "utf8");
		writeFileSync(join(tamperedDir, "001_sessions_messages.sql"), `${origSql}\n-- modified`, "utf8");
		const origChecksum = createHash("sha256").update(origSql, "utf8").digest("hex");
		const badFake = createFakeMysqlPool({ appliedMigrations: [{ version: 1, checksum: origChecksum }] });
		const badRepo = new MysqlSessionRepository({ pool: badFake.pool, migrationsDir: tamperedDir });
		await expect(badRepo.init()).rejects.toThrow("校验失败");
	});

	it("appendMessage 在 FOR UPDATE 事务中串行写入并处理越权或失败回滚", async () => {
		const fakeOk = createFakeMysqlPool({ lockedSessionRow: [{ id: "s1", message_count: 3 }] });
		const repoOk = new MysqlSessionRepository({ pool: fakeOk.pool });
		const msg = await repoOk.appendMessage({
			sessionId: "s1",
			userId: "alice",
			role: "user",
			content: "hello mysql",
			requestId: "req-1",
			inputTokens: 12,
			outputTokens: 8,
			costUsd: 0.002,
		});
		expect(msg).toMatchObject({ seq: 4, role: "user", content: "hello mysql", inputTokens: 12, outputTokens: 8 });
		expect(fakeOk.ops.map((o) => o.op)).toContain("begin");
		expect(fakeOk.ops.map((o) => o.op)).toContain("commit");
		expect(fakeOk.ops.map((o) => o.op)).toContain("release");

		// 会话不存在/非本人时回滚并返回 undefined
		const fakeMissing = createFakeMysqlPool({ lockedSessionRow: [] });
		const repoMissing = new MysqlSessionRepository({ pool: fakeMissing.pool });
		expect(
			await repoMissing.appendMessage({ sessionId: "s1", userId: "bob", role: "user", content: "x" }),
		).toBeUndefined();
		expect(fakeMissing.ops.map((o) => o.op)).toContain("rollback");
		expect(fakeMissing.ops.map((o) => o.op)).toContain("release");

		// INSERT 异常时回滚并释放连接
		const fakeErr = createFakeMysqlPool({ lockedSessionRow: [{ id: "s1", message_count: 0 }], throwOnInsert: true });
		const repoErr = new MysqlSessionRepository({ pool: fakeErr.pool });
		await expect(
			repoErr.appendMessage({ sessionId: "s1", userId: "alice", role: "user", content: "boom" }),
		).rejects.toThrow("simulated insert failure");
		expect(fakeErr.ops.map((o) => o.op)).toContain("rollback");
		expect(fakeErr.ops.map((o) => o.op)).toContain("release");
	});

	it("listSessionsForUser 与 listMessagesForUser 使用 keyset 游标而非 OFFSET，并支持 healthCheck", async () => {
		const now = new Date("2026-12-05T01:00:00.000Z");
		const fake = createFakeMysqlPool({
			sessionRow: [{ id: "s1", user_id: "alice", message_count: 2, created_at: now, updated_at: now }],
			sessionListRows: [
				{ id: "s2", user_id: "alice", title: "two", created_at: now, updated_at: now },
				{ id: "s1", user_id: "alice", title: "one", created_at: now, updated_at: now },
			],
			messageListRows: [
				{ id: 1, session_id: "s1", user_id: "alice", seq: 1, role: "user", content: "hi", created_at: now },
				{ id: 2, session_id: "s1", user_id: "alice", seq: 2, role: "assistant", content: "hello", created_at: now },
			],
		});
		const repo = new MysqlSessionRepository({ pool: fake.pool });

		const sessionsPage = await repo.listSessionsForUser("alice", { limit: 1 });
		expect(sessionsPage.hasMore).toBe(true);
		expect(sessionsPage.items).toHaveLength(1);
		expect(sessionsPage.nextCursor).toBeTruthy();

		const messagesPage = await repo.listMessagesForUser("s1", "alice", { limit: 1 });
		expect(messagesPage?.hasMore).toBe(true);
		expect(messagesPage?.items[0].seq).toBe(1);
		expect(messagesPage?.nextCursor).toBeTruthy();

		// 确认 SQL 不含 OFFSET
		expect(fake.ops.some((o) => o.sql?.includes("OFFSET"))).toBe(false);

		expect(await repo.deleteSessionForUser("s1", "alice")).toBe(true);
		expect(await repo.healthCheck()).toMatchObject({ driver: "mysql", ok: true, detail: { connectionLimit: 10 } });

		const downPool = createFakeMysqlPool({ pingError: new Error("ECONNREFUSED") });
		const downRepo = new MysqlSessionRepository({ pool: downPool.pool });
		expect(await downRepo.healthCheck()).toMatchObject({ driver: "mysql", ok: false });
	});

	it("MysqlSessionRepository reconcileInterruptedSessions 使用 FOR UPDATE 锁定会话并补写 interrupted", async () => {
		const now = new Date("2026-12-05T02:00:00.000Z");
		const fake = createFakeMysqlPool({
			danglingCandidates: [{ session_id: "s-crash", user_id: "alice" }],
			lockedSessionRow: [{ id: "s-crash", message_count: 1 }],
			lastMessageRow: [
				{
					seq: 1,
					role: "user",
					content: "mysql dangling",
					created_at: now,
					request_id: "req-m-1",
					model_id: "faux-1",
				},
			],
		});
		const repo = new MysqlSessionRepository({ pool: fake.pool });
		const reconciled = await repo.reconcileInterruptedSessions();
		expect(reconciled).toEqual([
			{
				sessionId: "s-crash",
				userId: "alice",
				userSeq: 1,
				userContent: "mysql dangling",
				userCreatedAt: now.toISOString(),
				assistantSeq: 2,
				requestId: "req-m-1",
			},
		]);
		expect(fake.ops.some((o) => o.sql?.includes("FOR UPDATE"))).toBe(true);
		expect(fake.ops.some((o) => o.sql?.includes("'interrupted'"))).toBe(true);
		expect(fake.ops.map((o) => o.op)).toContain("commit");
		expect(fake.ops.map((o) => o.op)).toContain("release");
	});
});

describe("SessionRepository 幂等键生命周期、租约接管与 TTL 清理", () => {
	it("SqliteSessionRepository 覆盖获取、并发冲突、完成重放、参数不匹配、租约接管、TTL 清理与崩溃清理", async () => {
		const store = new SqliteControlStore(":memory:");
		const repo = new SqliteSessionRepository(store);
		await repo.init();
		const t0 = new Date("2026-12-05T10:00:00.000Z");

		expect(
			await repo.beginIdempotency({
				userId: "alice",
				idempotencyKey: "k1",
				sessionId: "s1",
				requestHash: "hash-a",
				leaseOwner: "owner-1",
				leaseTtlMs: 1_000,
				recordTtlMs: 10_000,
				now: t0,
			}),
		).toEqual({ outcome: "acquired", takenOver: false });

		// 租约未过期：同 hash 返回 in_progress，不同 hash 返回 mismatch
		expect(
			await repo.beginIdempotency({
				userId: "alice",
				idempotencyKey: "k1",
				sessionId: "s1",
				requestHash: "hash-a",
				leaseOwner: "owner-2",
				leaseTtlMs: 1_000,
				recordTtlMs: 10_000,
				now: new Date(t0.getTime() + 500),
			}),
		).toMatchObject({ outcome: "in_progress" });
		expect(
			await repo.beginIdempotency({
				userId: "alice",
				idempotencyKey: "k1",
				sessionId: "s1",
				requestHash: "hash-b",
				leaseOwner: "owner-2",
				leaseTtlMs: 1_000,
				recordTtlMs: 10_000,
				now: new Date(t0.getTime() + 500),
			}),
		).toEqual({ outcome: "mismatch" });

		// 不同用户可以使用相同的 idempotencyKey
		expect(
			await repo.beginIdempotency({
				userId: "bob",
				idempotencyKey: "k1",
				sessionId: "s-bob",
				requestHash: "hash-bob",
				leaseOwner: "owner-bob",
				leaseTtlMs: 1_000,
				recordTtlMs: 10_000,
				now: t0,
			}),
		).toEqual({ outcome: "acquired", takenOver: false });

		// 租约过期后允许新持有者接管，且旧持有者无法完成或释放
		expect(
			await repo.beginIdempotency({
				userId: "alice",
				idempotencyKey: "k1",
				sessionId: "s1",
				requestHash: "hash-a",
				leaseOwner: "owner-2",
				leaseTtlMs: 2_000,
				recordTtlMs: 10_000,
				now: new Date(t0.getTime() + 1_500),
			}),
		).toEqual({ outcome: "acquired", takenOver: true });

		expect(
			await repo.completeIdempotency({
				userId: "alice",
				idempotencyKey: "k1",
				leaseOwner: "owner-1",
				httpStatus: 200,
				responseJson: '{"stale":true}',
				expiresAt: new Date(t0.getTime() + 10_000),
			}),
		).toBe(false);
		expect(await repo.releaseIdempotency({ userId: "alice", idempotencyKey: "k1", leaseOwner: "owner-1" })).toBe(
			false,
		);

		expect(
			await repo.completeIdempotency({
				userId: "alice",
				idempotencyKey: "k1",
				leaseOwner: "owner-2",
				httpStatus: 200,
				responseJson: '{"code":"OK","data":{"ok":1}}',
				expiresAt: new Date(t0.getTime() + 10_000),
			}),
		).toBe(true);

		expect(
			await repo.beginIdempotency({
				userId: "alice",
				idempotencyKey: "k1",
				sessionId: "s1",
				requestHash: "hash-a",
				leaseOwner: "owner-3",
				leaseTtlMs: 1_000,
				recordTtlMs: 10_000,
				now: new Date(t0.getTime() + 3_000),
			}),
		).toEqual({ outcome: "replay", httpStatus: 200, responseJson: '{"code":"OK","data":{"ok":1}}' });

		// TTL 过期后清理并允许以新请求复用 key
		expect(await repo.purgeExpiredIdempotencyKeys(new Date(t0.getTime() + 20_000))).toBe(2);
		expect(
			await repo.beginIdempotency({
				userId: "alice",
				idempotencyKey: "k1",
				sessionId: "s1",
				requestHash: "hash-new",
				leaseOwner: "owner-4",
				leaseTtlMs: 1_000,
				recordTtlMs: 10_000,
				now: new Date(t0.getTime() + 21_000),
			}),
		).toEqual({ outcome: "acquired", takenOver: false });

		// reconcileInterruptedSessions 清理悬空会话关联的 in_progress 幂等键
		const crashed = await repo.createSession({ userId: "alice", title: "crashed-idem" });
		await repo.appendMessage({ sessionId: crashed.id, userId: "alice", role: "user", content: "dangling" });
		await repo.beginIdempotency({
			userId: "alice",
			idempotencyKey: "k-crash",
			sessionId: crashed.id,
			requestHash: "hash-crash",
			leaseOwner: "dead-owner",
			leaseTtlMs: 60_000,
			recordTtlMs: 60_000,
		});
		const reconciled = await repo.reconcileInterruptedSessions();
		expect(reconciled).toHaveLength(1);
		expect(
			await repo.beginIdempotency({
				userId: "alice",
				idempotencyKey: "k-crash",
				sessionId: crashed.id,
				requestHash: "hash-crash",
				leaseOwner: "recovered-owner",
				leaseTtlMs: 60_000,
				recordTtlMs: 60_000,
			}),
		).toEqual({ outcome: "acquired", takenOver: false });

		store.close();
	});

	it("MysqlSessionRepository beginIdempotency 处理 ER_DUP_ENTRY + FOR UPDATE 冲突/重放/租约接管", async () => {
		const storeMap = new Map<
			string,
			{
				id: number;
				session_id: string;
				request_hash: string;
				status: string;
				lease_owner: string | null;
				http_status: number | null;
				response_json: string | null;
				lease_expires_at: Date;
				expires_at: Date;
			}
		>();
		let nextId = 1;
		const ops: string[] = [];

		const runSql = async (sql: string, params: MysqlParams = []): Promise<[unknown, unknown]> => {
			const normalized = sql.replace(/\s+/g, " ").trim();
			ops.push(normalized);
			if (normalized.startsWith("INSERT INTO idempotency_keys")) {
				const key = `${String(params[0])}:${String(params[1])}`;
				if (storeMap.has(key)) {
					const dup = Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY", errno: 1062 });
					throw dup;
				}
				storeMap.set(key, {
					id: nextId++,
					session_id: String(params[2]),
					request_hash: String(params[3]),
					status: "in_progress",
					lease_owner: String(params[4]),
					http_status: null,
					response_json: null,
					lease_expires_at: params[5] as Date,
					expires_at: params[6] as Date,
				});
				return [{ insertId: nextId - 1, affectedRows: 1 }, []];
			}
			if (normalized.includes("FROM idempotency_keys") && normalized.includes("FOR UPDATE")) {
				const key = `${String(params[0])}:${String(params[1])}`;
				const row = storeMap.get(key);
				return [row ? [row] : [], []];
			}
			if (normalized.startsWith("UPDATE idempotency_keys SET session_id = ?, lease_owner = ?")) {
				const targetId = Number(params[5]);
				for (const row of storeMap.values()) {
					if (row.id === targetId) {
						row.session_id = String(params[0]);
						row.lease_owner = String(params[1]);
						row.lease_expires_at = params[2] as Date;
						row.expires_at = params[3] as Date;
						return [{ affectedRows: 1 }, []];
					}
				}
				return [{ affectedRows: 0 }, []];
			}
			if (normalized.startsWith("UPDATE idempotency_keys SET status = 'completed'")) {
				const key = `${String(params[4])}:${String(params[5])}`;
				const row = storeMap.get(key);
				if (row && row.status === "in_progress" && row.lease_owner === String(params[6])) {
					row.status = "completed";
					row.http_status = Number(params[0]);
					row.response_json = String(params[1]);
					row.expires_at = params[2] as Date;
					return [{ affectedRows: 1 }, []];
				}
				return [{ affectedRows: 0 }, []];
			}
			return [{ affectedRows: 1 }, []];
		};

		const conn: MysqlConnectionLike = {
			execute: runSql,
			query: runSql,
			beginTransaction: async () => {},
			commit: async () => {},
			rollback: async () => {},
			release: () => {},
		};
		const pool: MysqlPoolLike = {
			execute: runSql,
			query: runSql,
			getConnection: async () => conn,
			end: async () => {},
		};
		const repo = new MysqlSessionRepository({ pool });
		const t0 = new Date("2026-12-05T10:00:00.000Z");

		expect(
			await repo.beginIdempotency({
				userId: "alice",
				idempotencyKey: "mk-1",
				sessionId: "s1",
				requestHash: "h1",
				leaseOwner: "o1",
				leaseTtlMs: 1_000,
				recordTtlMs: 60_000,
				now: t0,
			}),
		).toEqual({ outcome: "acquired", takenOver: false });

		expect(
			await repo.beginIdempotency({
				userId: "alice",
				idempotencyKey: "mk-1",
				sessionId: "s1",
				requestHash: "h1",
				leaseOwner: "o2",
				leaseTtlMs: 1_000,
				recordTtlMs: 60_000,
				now: new Date(t0.getTime() + 200),
			}),
		).toMatchObject({ outcome: "in_progress" });

		// 租约过期接管
		expect(
			await repo.beginIdempotency({
				userId: "alice",
				idempotencyKey: "mk-1",
				sessionId: "s1",
				requestHash: "h1",
				leaseOwner: "o2",
				leaseTtlMs: 5_000,
				recordTtlMs: 60_000,
				now: new Date(t0.getTime() + 2_000),
			}),
		).toEqual({ outcome: "acquired", takenOver: true });

		expect(
			await repo.completeIdempotency({
				userId: "alice",
				idempotencyKey: "mk-1",
				leaseOwner: "o2",
				httpStatus: 200,
				responseJson: '{"ok":true}',
				expiresAt: new Date(t0.getTime() + 60_000),
			}),
		).toBe(true);

		expect(
			await repo.beginIdempotency({
				userId: "alice",
				idempotencyKey: "mk-1",
				sessionId: "s1",
				requestHash: "h1",
				leaseOwner: "o3",
				leaseTtlMs: 5_000,
				recordTtlMs: 60_000,
				now: new Date(t0.getTime() + 3_000),
			}),
		).toEqual({ outcome: "replay", httpStatus: 200, responseJson: '{"ok":true}' });
		expect(ops.some((sql) => sql.includes("FOR UPDATE"))).toBe(true);
	});

	it("MysqlSessionRepository 仅通过公开连接池事件统计 total/active/idle/enqueue，不读取私有字段", () => {
		const emitter = new EventEmitter();
		const conn1 = new EventEmitter();
		const conn2 = new EventEmitter();
		const pool: MysqlPoolLike = {
			execute: async () => [[], []],
			query: async () => [[], []],
			getConnection: async () => {
				throw new Error("unused");
			},
			end: async () => {},
			on: (event, listener) => {
				emitter.on(event, listener);
				return emitter;
			},
		};

		const repo = new MysqlSessionRepository({ config: { connectionLimit: 12 }, pool });
		expect(repo.getPoolMetrics()).toEqual({
			connectionLimit: 12,
			total: 0,
			active: 0,
			idle: 0,
			enqueuedTotal: 0,
			acquiredTotal: 0,
			releasedTotal: 0,
		});

		emitter.emit("connection", conn1);
		emitter.emit("acquire", conn1);
		emitter.emit("connection", conn2);
		emitter.emit("acquire", conn2);
		emitter.emit("enqueue");
		expect(repo.getPoolMetrics()).toEqual({
			connectionLimit: 12,
			total: 2,
			active: 2,
			idle: 0,
			enqueuedTotal: 1,
			acquiredTotal: 2,
			releasedTotal: 0,
		});

		emitter.emit("release", conn1);
		expect(repo.getPoolMetrics()).toEqual({
			connectionLimit: 12,
			total: 2,
			active: 1,
			idle: 1,
			enqueuedTotal: 1,
			acquiredTotal: 2,
			releasedTotal: 1,
		});

		// 连接关闭或报错销毁时自动从存活集合中移除
		conn1.emit("end");
		conn2.emit("error", new Error("broken pipe"));
		expect(repo.getPoolMetrics()).toEqual({
			connectionLimit: 12,
			total: 0,
			active: 0,
			idle: 0,
			enqueuedTotal: 1,
			acquiredTotal: 2,
			releasedTotal: 1,
		});
	});

	it("appendMessage 在 SQLite 与 MySQL 仓储中强制校验 fencing token，拒绝旧持锁者写入", async () => {
		const store = new SqliteControlStore(":memory:");
		const sqliteRepo = new SqliteSessionRepository(store);
		await sqliteRepo.init();
		const session = await sqliteRepo.createSession({ userId: "alice", title: "fence" });

		// 持锁者 A（fencingToken=2）先写入
		const msgA = await sqliteRepo.appendMessage({
			sessionId: session.id,
			userId: "alice",
			role: "user",
			content: "token 2",
			fencingToken: 2,
		});
		expect(msgA?.seq).toBe(1);
		expect((await sqliteRepo.getSessionForUser(session.id, "alice"))?.lastFencingToken).toBe(2);

		// 持锁者 B 拿着更新后的 token=5 写入，推高 last_fencing_token
		const msgB = await sqliteRepo.appendMessage({
			sessionId: session.id,
			userId: "alice",
			role: "assistant",
			content: "token 5",
			fencingToken: 5,
		});
		expect(msgB?.seq).toBe(2);
		expect((await sqliteRepo.getSessionForUser(session.id, "alice"))?.lastFencingToken).toBe(5);

		// 旧持锁者 A 迟到写回（token=2 < 5）：被硬拒绝并回滚，不写入 messages
		await expect(
			sqliteRepo.appendMessage({
				sessionId: session.id,
				userId: "alice",
				role: "assistant",
				content: "stale token 2",
				fencingToken: 2,
			}),
		).rejects.toThrow(StaleFencingTokenError);
		const listed = await sqliteRepo.listMessagesForUser(session.id, "alice");
		expect(listed?.items).toHaveLength(2);
		store.close();

		// MySQL mock 同样在 FOR UPDATE 事务内校验 last_fencing_token 并回滚
		const fakeStale = createFakeMysqlPool({
			lockedSessionRow: [{ id: "s1", message_count: 2, last_fencing_token: 5 }],
		});
		const mysqlRepo = new MysqlSessionRepository({ pool: fakeStale.pool });
		await expect(
			mysqlRepo.appendMessage({
				sessionId: "s1",
				userId: "alice",
				role: "assistant",
				content: "stale mysql",
				fencingToken: 3,
			}),
		).rejects.toThrow(StaleFencingTokenError);
		expect(fakeStale.ops.map((o) => o.op)).toContain("rollback");
		expect(fakeStale.ops.map((o) => o.op)).toContain("release");
		expect(fakeStale.ops.some((o) => o.sql?.includes("INSERT INTO messages"))).toBe(false);
	});

	it("MysqlSessionRepository 支持 session_runs、appendRunEvent 与过期租约 FOR UPDATE 中断", async () => {
		const fake = createFakeMysqlPool({
			lockedRunRow: [
				{
					id: "run-1",
					session_id: "s1",
					user_id: "alice",
					request_id: "req-1",
					input_content: "hello",
					status: "running",
					owner_instance_id: "app-1",
					heartbeat_at: "2026-12-05T10:00:00.000Z",
					lease_expires_at: "2026-12-05T10:00:02.000Z",
					user_message_seq: 1,
					last_event_id: 2,
					created_at: "2026-12-05T10:00:00.000Z",
					updated_at: "2026-12-05T10:00:00.000Z",
				},
			],
		});
		const repo = new MysqlSessionRepository({ pool: fake.pool });

		const ev = await repo.appendRunEvent({
			runId: "run-1",
			eventType: "delta",
			payloadJson: JSON.stringify({ text: "chunk" }),
		});
		expect(ev.eventId).toBe(3);

		const interrupted = await repo.markRunInterruptedIfLeaseExpired("run-1", new Date("2026-12-05T10:01:00.000Z"));
		expect(interrupted?.status).toBe("interrupted");
		expect(interrupted?.lastEventId).toBe(3);
		expect(interrupted?.errorCode).toBe("INTERRUPTED");
		expect(fake.ops.some((o) => o.sql?.includes("INSERT INTO session_run_events"))).toBe(true);
	});

	it("markExpiredRunsInterrupted 将 lease_expires_at <= ? 下推到 SQL WHERE 且 SQLite 命中复合索引", async () => {
		const cutoff = new Date("2026-12-05T10:05:00.000Z");
		const fake = createFakeMysqlPool();
		const mysqlRepo = new MysqlSessionRepository({ pool: fake.pool });
		await mysqlRepo.markExpiredRunsInterrupted(cutoff);
		const selectOp = fake.ops.find((o) => o.sql?.includes("FROM session_runs"));
		expect(selectOp?.sql).toContain("AND lease_expires_at <= ?");
		expect(selectOp?.params).toEqual([cutoff]);

		const store = new SqliteControlStore(":memory:");
		const sqliteRepo = new SqliteSessionRepository(store);
		const sess = await sqliteRepo.createSession({ userId: "alice", title: "run-idx" });
		await sqliteRepo.createRun({
			sessionId: sess.id,
			userId: "alice",
			requestId: "req-idx",
			inputContent: "hi",
			ownerInstanceId: "app-1",
			leaseTtlMs: 1_000,
			now: new Date("2026-12-05T10:00:00.000Z"),
		});
		const expired = await sqliteRepo.markExpiredRunsInterrupted(cutoff);
		expect(expired).toHaveLength(1);
		expect(expired[0].status).toBe("interrupted");

		const plan = store.explainQueryPlan(
			"SELECT id, lease_expires_at FROM session_runs WHERE status IN ('queued', 'running') AND lease_expires_at <= ? ORDER BY lease_expires_at ASC",
			cutoff.toISOString(),
		);
		expect(plan.some((row) => row.detail.includes("idx_session_runs_status_lease"))).toBe(true);
		store.close();
	});
});
