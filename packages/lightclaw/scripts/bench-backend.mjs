#!/usr/bin/env node
/**
 * 离线后端工程基建对比基准（零网络、零外部凭证）：
 * 1. 20,000 条工具审计记录：全量 JSONL 线性解析 vs SQLite WAL 复合索引查询
 * 2. 5,000 条冷归档对话检索：全量内存 BM25 重算 vs SQLite FTS5 首次建库 + 增量跳过检索
 * 3. 40 频道突发调度：GlobalRunScheduler(maxConcurrent=4) 公平并发 + ProviderGovernor 半开单探针熔断
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { filterRecords, parseAuditLines } from "../src/audit/query.ts";
import { ProviderGovernor } from "../src/concurrency/rate-limiter.ts";
import { GlobalRunScheduler } from "../src/concurrency/scheduler.ts";
import { searchColdArchive } from "../src/memory/archive-search.ts";
import { SqliteControlStore } from "../src/storage/sqlite-store.ts";

const root = mkdtempSync(join(tmpdir(), "lightclaw-backend-bench-"));

try {
	// 1. Audit Query Benchmark (20,000 rows)
	const auditRows = 20_000;
	const jsonlPath = join(root, "tool-calls.jsonl");
	const sqlite = new SqliteControlStore(join(root, "bench.sqlite"));
	const lines = [];
	for (let i = 0; i < auditRows; i++) {
		const channelId = `C-${i % 20}`;
		const toolName = i % 5 === 0 ? "bash" : i % 3 === 0 ? "mcp__docs__search" : "read";
		const outcome = i % 17 === 0 ? "blocked" : i % 11 === 0 ? "error" : "ok";
		const decision = outcome === "blocked" ? "approve" : "allow";
		const ts = new Date(1_700_000_000_000 + i * 1000).toISOString();
		const row = {
			ts,
			runId: `run-${Math.floor(i / 4)}`,
			channelId,
			toolCallId: `tc-${i}`,
			toolName,
			capabilities: ["fs:read"],
			trust: "trusted",
			decision,
			argsDigest: "a".repeat(64),
			argsSummary: `${toolName}: item-${i}`,
			outcome,
			durationMs: (i % 80) + 1,
		};
		lines.push(JSON.stringify(row));
		sqlite.insertToolAudit(row);
	}
	writeFileSync(jsonlPath, `${lines.join("\n")}\n`, "utf8");

	const jsonlStart = performance.now();
	const jsonlParsed = parseAuditLines(readFileSync(jsonlPath, "utf8"));
	const jsonlFiltered = filterRecords(jsonlParsed, { channel: "C-7", outcome: "blocked", last: 20 });
	const jsonlMs = performance.now() - jsonlStart;

	const sqlStart = performance.now();
	const sqlFiltered = sqlite.queryToolAudit({ channel: "C-7", outcome: "blocked", limit: 20 });
	const sqlMs = performance.now() - sqlStart;

	// 2. Cold Archive Search Benchmark (5,000 log lines)
	const channelDir = join(root, "work", "C-bench");
	mkdirSync(channelDir, { recursive: true });
	const logPath = join(channelDir, "log.jsonl");
	const logLines = [];
	for (let i = 0; i < 5_000; i++) {
		const topic =
			i === 4200
				? "网关 TLS 证书轮转部署到生产集群端口 8443"
				: `Routine status message #${i} processing queue item batch-${i % 50}`;
		logLines.push(
			JSON.stringify({
				date: "2026-12-01",
				ts: String(i + 1),
				userName: `user-${i % 10}`,
				text: topic,
			}),
		);
	}
	writeFileSync(logPath, `${logLines.join("\n")}\n`, "utf8");
	const scope = {
		workspaceHostDir: join(root, "work"),
		channelDir,
		channelId: "C-bench",
		visibleWorkspaceRoot: join(root, "work"),
		channelIsolated: false,
	};

	const bm25Start = performance.now();
	const bm25Hits = searchColdArchive(scope, "证书轮转 8443", 4);
	const bm25Ms = performance.now() - bm25Start;

	const ftsColdStart = performance.now();
	const ftsColdHits = searchColdArchive(scope, "证书轮转 8443", 4, sqlite);
	const ftsColdMs = performance.now() - ftsColdStart;

	const ftsWarmStart = performance.now();
	const ftsWarmHits = searchColdArchive(scope, "证书轮转 8443", 4, sqlite);
	const ftsWarmMs = performance.now() - ftsWarmStart;

	// 3. 40-channel Burst Concurrency + Half-Open Circuit Breaker
	const scheduler = new GlobalRunScheduler({ maxConcurrentRuns: 4, maxWaitingRuns: 64, acquireTimeoutMs: 5_000 });
	let active = 0;
	let peakActive = 0;
	const burstStart = performance.now();
	await Promise.all(
		Array.from({ length: 40 }, async (_, idx) => {
			const lease = await scheduler.acquire({ channelId: `C-${idx % 10}` });
			active++;
			peakActive = Math.max(peakActive, active);
			await new Promise((resolve) => setTimeout(resolve, 2));
			active--;
			lease.release();
		}),
	);
	const burstMs = performance.now() - burstStart;

	let nowMs = 10_000;
	const governor = new ProviderGovernor({
		maxConcurrentPerProvider: 4,
		failureThreshold: 2,
		baseCooldownMs: 1_000,
		now: () => nowMs,
	});
	const key = "primary/model";
	governor.recordFailure(key, true);
	governor.recordFailure(key, true);
	const blockedDuringCooldown = governor.canAttempt(key).allowed;
	nowMs += 1_001;
	const probeChecks = Array.from({ length: 20 }, () => governor.canAttempt(key).allowed);
	const halfOpenAllowedCount = probeChecks.filter(Boolean).length;
	governor.recordSuccess(key);

	sqlite.close();
	scheduler.close();

	console.log(
		JSON.stringify(
			{
				audit20k: {
					jsonlScanMs: Number(jsonlMs.toFixed(2)),
					sqliteIndexedMs: Number(sqlMs.toFixed(2)),
					matchedCount: sqlFiltered.records.length,
					jsonlMatchedCount: jsonlFiltered.length,
				},
				archive5k: {
					inMemoryBm25Ms: Number(bm25Ms.toFixed(2)),
					sqliteFtsColdMs: Number(ftsColdMs.toFixed(2)),
					sqliteFtsWarmMs: Number(ftsWarmMs.toFixed(2)),
					hits: { bm25: bm25Hits.length, ftsCold: ftsColdHits.length, ftsWarm: ftsWarmHits.length },
				},
				concurrency40Channels: {
					peakActiveRuns: peakActive,
					totalAcquired: scheduler.snapshot().totalAcquired,
					burstMs: Number(burstMs.toFixed(2)),
					blockedDuringCooldown,
					halfOpenAllowedProbesOutOf20: halfOpenAllowedCount,
				},
			},
			null,
			2,
		),
	);
} finally {
	rmSync(root, { recursive: true, force: true });
}
