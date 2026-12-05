import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resolveControlSqlitePath } from "../src/audit/storage.js";
import { searchColdArchive } from "../src/memory/archive-search.js";
import type { MemoryScopeConfig } from "../src/memory/layout-lint.js";
import { SqliteControlStore } from "../src/storage/sqlite-store.js";

const roots: string[] = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-sqlite-"));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("SqliteControlStore 存储、租约与 FTS5 检索", () => {
	it("开启 WAL、0600 权限并拒绝符号链接数据库文件", () => {
		const root = tempRoot();
		const dbPath = join(root, "control", "lightclaw-state.sqlite");
		const store = new SqliteControlStore(dbPath);
		expect(store.stats()).toMatchObject({
			dbPath,
			schemaVersion: 5,
			journalMode: "wal",
		});
		expect(statSync(dbPath).mode & 0o777).toBe(0o600);
		store.close();

		// 重复打开幂等迁移
		const reopened = new SqliteControlStore(dbPath);
		expect(reopened.stats().schemaVersion).toBe(5);
		reopened.close();

		const linkPath = join(root, "control", "link.sqlite");
		symlinkSync(dbPath, linkPath);
		expect(() => new SqliteControlStore(linkPath)).toThrow("单链接普通文件");
	});

	it("支持索引化工具审计查询、统计汇总与 CLI 查询", () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		mkdirSync(workDir, { recursive: true });
		const dbPath = resolveControlSqlitePath(workDir);
		const store = new SqliteControlStore(dbPath);

		store.insertToolAudit({
			ts: "2026-12-01T10:00:00.000Z",
			runId: "r1",
			channelId: "C1",
			toolCallId: "tc1",
			toolName: "bash",
			capabilities: ["exec"],
			trust: "trusted",
			decision: "allow",
			argsDigest: "a".repeat(64),
			argsSummary: "bash: ls",
			outcome: "ok",
			durationMs: 25,
		});
		store.insertToolAudit({
			ts: "2026-12-02T10:00:00.000Z",
			runId: "r2",
			channelId: "C1",
			toolCallId: "tc2",
			toolName: "mcp__docs__edit",
			capabilities: ["mcp:write"],
			trust: "trusted",
			decision: "approve",
			argsDigest: "b".repeat(64),
			argsSummary: "mcp__docs__edit",
			outcome: "blocked",
			durationMs: 0,
		});
		store.insertToolAudit({
			ts: "2026-12-03T10:00:00.000Z",
			runId: "r3",
			channelId: "C2",
			toolCallId: "tc3",
			toolName: "bash",
			capabilities: ["exec"],
			trust: "trusted",
			decision: "allow",
			argsDigest: "c".repeat(64),
			argsSummary: "bash: fail",
			outcome: "error",
			durationMs: 75,
			errorClass: "nonzero-exit",
		});

		const filtered = store.queryToolAudit({
			channel: "C1",
			since: "2026-12-01T12:00:00.000Z",
		});
		expect(filtered.total).toBe(1);
		expect(filtered.records[0].toolName).toBe("mcp__docs__edit");

		const paged = store.queryToolAudit({ limit: 2, offset: 0 });
		expect(paged.total).toBe(3);
		expect(paged.records.map((r) => r.toolCallId)).toEqual(["tc2", "tc3"]);

		const summary = store.summarizeToolAudit();
		expect(summary.total).toBe(3);
		expect(summary.byOutcome).toEqual({ ok: 1, blocked: 1, error: 1 });
		expect(summary.byDecision).toEqual({ allow: 2, approve: 1 });
		expect(summary.topTools[0]).toEqual({ toolName: "bash", count: 2 });
		store.close();

		const tsx = fileURLToPath(new URL("../../../node_modules/.bin/tsx", import.meta.url));
		const cli = fileURLToPath(new URL("../src/audit/cli.ts", import.meta.url));
		if (existsSync(tsx)) {
			const out = execFileSync(tsx, [cli, workDir, "--stats", "--json", "--since=2026-12-02T00:00:00.000Z"], {
				encoding: "utf8",
				env: { ...process.env, NODE_OPTIONS: "" },
			});
			expect(JSON.parse(out.trim())).toMatchObject({ total: 2 });
		}
	});

	it("支持 inbox_ledger 乐观锁 CAS 与 channel_leases 单调 fencing_token", () => {
		const store = new SqliteControlStore(":memory:");
		store.upsertInboxRecord({
			version: 1,
			revision: 0,
			id: "a".repeat(64),
			event: {
				origin: "platform",
				type: "dm",
				channel: "C1",
				ts: "1",
				user: "u1",
				text: "hi",
			},
			isEvent: false,
			fingerprint: "f".repeat(64),
			status: "queued",
			acceptedAt: 100,
			expiresAt: 200,
			attempts: 0,
		});

		const casOk = store.compareAndSwapInboxStatus("a".repeat(64), 0, "running");
		expect(casOk).toEqual({ updated: true, currentRevision: 1 });
		const casStale = store.compareAndSwapInboxStatus("a".repeat(64), 0, "completed");
		expect(casStale).toEqual({ updated: false, currentRevision: 1 });

		const l1 = store.acquireChannelLease("C1", "worker-1", 1_000, 10_000);
		expect(l1).toMatchObject({ acquired: true, fencingToken: 1, holder: "worker-1" });

		// 未过期前其他 worker 不能抢占
		const l2 = store.acquireChannelLease("C1", "worker-2", 1_000, 10_500);
		expect(l2).toMatchObject({ acquired: false, holder: "worker-1" });

		// 过期后新 worker 接管并单调递增 fencingToken
		const l3 = store.acquireChannelLease("C1", "worker-2", 1_000, 11_500);
		expect(l3).toMatchObject({ acquired: true, fencingToken: 2, holder: "worker-2" });

		// 旧 token 续约和释放均被拒绝
		expect(store.renewChannelLease("C1", "worker-1", 1, 1_000, 11_600)).toBe(false);
		expect(store.releaseChannelLease("C1", "worker-1", 1)).toBe(false);
		expect(store.renewChannelLease("C1", "worker-2", 2, 1_000, 11_600)).toBe(true);
		expect(store.releaseChannelLease("C1", "worker-2", 2)).toBe(true);
		store.close();
	});

	it("支持冷归档 FTS5 中英双语检索、O(1) 跳过与增量追加/轮转重建", () => {
		const root = tempRoot();
		const channelDir = join(root, "C-arch");
		mkdirSync(channelDir, { recursive: true });
		const logPath = join(channelDir, "log.jsonl");
		writeFileSync(
			logPath,
			`${[
				JSON.stringify({ date: "2026-12-01", ts: "1", userName: "alice", text: "部署网关到生产环境端口 8443" }),
				JSON.stringify({
					date: "2026-12-01",
					ts: "2",
					userName: "bob",
					text: "Deploying microservice webhook pipeline",
				}),
			].join("\n")}\n`,
			"utf8",
		);

		const scope: MemoryScopeConfig = {
			workspaceHostDir: root,
			channelDir,
			channelId: "C-arch",
			visibleWorkspaceRoot: root,
			channelIsolated: false,
		};
		const store = new SqliteControlStore(":memory:");

		const hitsZh = searchColdArchive(scope, "生产环境 8443", 4, store);
		expect(hitsZh.length).toBe(1);
		expect(hitsZh[0].excerpt).toContain("8443");

		// 词干折叠检索英文（Deploying <-> deployed 均折叠为 deploy）
		const hitsEn = searchColdArchive(scope, "deployed", 4, store);
		expect(hitsEn.length).toBe(1);
		expect(hitsEn[0].excerpt).toContain("Deploying");

		// 文件未变时直接命中索引（chunkCount 保持 1）
		const stateBefore = store.getArchiveFileState("C-arch", "log.jsonl");
		expect(stateBefore?.chunkCount).toBe(1);

		// 追加大量新内容触发增量追加索引
		const appended = Array.from({ length: 40 }, (_, i) =>
			JSON.stringify({
				date: "2026-12-02",
				ts: String(100 + i),
				userName: "carol",
				text: `Incremental entry ${i} discussing kubernetes ingress certificate rotation`,
			}),
		).join("\n");
		appendFileSync(logPath, `${appended}\n`, "utf8");

		const hitsAppended = searchColdArchive(scope, "certificate rotation", 4, store);
		expect(hitsAppended.length).toBeGreaterThan(0);
		expect(hitsAppended[0].excerpt).toContain("certificate rotation");
		const stateAfterAppend = store.getArchiveFileState("C-arch", "log.jsonl")!;
		expect(stateAfterAppend.chunkCount).toBeGreaterThan(stateBefore!.chunkCount);

		// 文件截断替换后自动全量重建且清除旧记录
		writeFileSync(
			logPath,
			`${JSON.stringify({ date: "2026-12-03", ts: "999", userName: "dave", text: "全新重建后的唯一归档记录" })}\n`,
			"utf8",
		);
		expect(searchColdArchive(scope, "certificate rotation", 4, store)).toEqual([]);
		const hitsReplaced = searchColdArchive(scope, "唯一归档记录", 4, store);
		expect(hitsReplaced).toHaveLength(1);
		expect(hitsReplaced[0].excerpt).toContain("全新重建");
		store.close();
	});

	it("支持 session_runs 与 session_run_events 持久化、自增 event_id 与租约过期中断", () => {
		const root = tempRoot();
		const store = new SqliteControlStore(join(root, "control", "runs.sqlite"));
		const session = store.createSession({ userId: "alice", title: "runs" });
		const t0 = new Date("2026-12-05T10:00:00.000Z");
		const run = store.createRun({
			sessionId: session.id,
			userId: "alice",
			requestId: "req-1",
			inputContent: "hello",
			ownerInstanceId: "inst-1",
			leaseTtlMs: 2_000,
			now: t0,
		});
		expect(run.status).toBe("queued");

		expect(
			store.markRunRunning({
				runId: run.id,
				ownerInstanceId: "inst-1",
				userMessageSeq: 1,
				leaseExpiresAt: new Date(t0.getTime() + 2_000),
				now: t0,
			}),
		).toBe(true);

		const e1 = store.appendRunEvent({
			runId: run.id,
			eventType: "start",
			payloadJson: JSON.stringify({ request_id: "req-1" }),
			now: t0,
		});
		const e2 = store.appendRunEvent({
			runId: run.id,
			eventType: "delta",
			payloadJson: JSON.stringify({ text: "hi" }),
			now: t0,
		});
		expect([e1.eventId, e2.eventId]).toEqual([1, 2]);
		expect(store.listRunEvents(run.id, 1).map((e) => e.eventId)).toEqual([2]);

		// 未过期前不触发中断，过期后写入 interrupted 状态并追加终态 error 事件
		expect(store.markRunInterruptedIfLeaseExpired(run.id, new Date(t0.getTime() + 500))).toBeUndefined();
		const interrupted = store.markRunInterruptedIfLeaseExpired(run.id, new Date(t0.getTime() + 3_000));
		expect(interrupted?.status).toBe("interrupted");
		expect(interrupted?.lastEventId).toBe(3);
		const tailEvents = store.listRunEvents(run.id, 2);
		expect(tailEvents).toHaveLength(1);
		expect(tailEvents[0].eventType).toBe("error");
		expect(tailEvents[0].payloadJson).toContain('"INTERRUPTED"');
		store.close();
	});
});
