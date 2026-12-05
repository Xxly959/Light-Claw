import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { ProviderGovernor, TokenBucketLimiter } from "../src/concurrency/rate-limiter.js";
import { GlobalRunScheduler } from "../src/concurrency/scheduler.js";
import { loadMcpServerConfigs } from "../src/mcp/config.js";
import { createMcpManager } from "../src/mcp/manager.js";
import { createRoutedStream, ModelRouter } from "../src/model-router.js";

const roots: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-conc-"));
	roots.push(root);
	return root;
}

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()!();
	}
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("GlobalRunScheduler 全局并发与公平调度", () => {
	it("限制全局最大并发数并按频道轮转公平出队，高优通道优先", async () => {
		const scheduler = new GlobalRunScheduler({ maxConcurrentRuns: 2, maxWaitingRuns: 10, acquireTimeoutMs: 5_000 });
		const g1 = deferred();
		const g2 = deferred();

		const l1 = await scheduler.acquire({ channelId: "C1" });
		const l2 = await scheduler.acquire({ channelId: "C2" });
		expect(scheduler.snapshot().active).toBe(2);

		const order: string[] = [];
		const wC1a = scheduler.acquire({ channelId: "C1" }).then((l) => {
			order.push("C1-a");
			l.release();
		});
		const wC1b = scheduler.acquire({ channelId: "C1" }).then((l) => {
			order.push("C1-b");
			l.release();
		});
		const wC2 = scheduler.acquire({ channelId: "C2" }).then((l) => {
			order.push("C2-a");
			l.release();
		});
		const wHigh = scheduler.acquire({ channelId: "C3", priority: "high" }).then((l) => {
			order.push("C3-high");
			l.release();
		});

		expect(scheduler.snapshot().waiting).toBe(4);
		void g1.promise;
		void g2.promise;
		l1.release();
		l2.release();
		await Promise.all([wC1a, wC1b, wC2, wHigh]);

		expect(order[0]).toBe("C3-high");
		// C1-a 出队后轮转到 C2-a，最后才是 C1-b
		expect(order.slice(1)).toEqual(["C1-a", "C2-a", "C1-b"]);
		scheduler.close();
	});

	it("支持队列满拒绝、超时、AbortSignal 取消与 close() 清理", async () => {
		const scheduler = new GlobalRunScheduler({ maxConcurrentRuns: 1, maxWaitingRuns: 1, acquireTimeoutMs: 40 });
		const held = await scheduler.acquire({ channelId: "C1" });

		const ctrl = new AbortController();
		const abortedWait = scheduler.acquire({ channelId: "C2", signal: ctrl.signal, timeoutMs: 2_000 });
		await expect(scheduler.acquire({ channelId: "C3" })).rejects.toThrow("已满");

		ctrl.abort();
		await expect(abortedWait).rejects.toThrow("取消");

		await expect(scheduler.acquire({ channelId: "C4", timeoutMs: 25 })).rejects.toThrow("超时");

		const waitingOnClose = scheduler.acquire({ channelId: "C5", timeoutMs: 5_000 });
		scheduler.close();
		await expect(waitingOnClose).rejects.toThrow("关闭");
		held.release();
		expect(scheduler.snapshot()).toMatchObject({
			totalRejected: 1,
			totalCancelled: 1,
			totalTimedOut: 1,
		});
	});
});

describe("TokenBucketLimiter 与 ProviderGovernor 共享熔断/限流", () => {
	it("TokenBucketLimiter 支持突发与匀速补充", async () => {
		let nowMs = 1_000;
		const bucket = new TokenBucketLimiter({ capacity: 3, refillPerSecond: 2, now: () => nowMs });
		expect(bucket.tryAcquire(2)).toBe(true);
		expect(bucket.tryAcquire(1)).toBe(true);
		expect(bucket.tryAcquire(1)).toBe(false);

		nowMs += 500; // +1 token
		expect(bucket.tryAcquire(1)).toBe(true);
		expect(bucket.tryAcquire(1)).toBe(false);
	});

	it("跨频道共享半开单探针熔断器并支持指数退避，防止惊群重试", async () => {
		let nowMs = 10_000;
		const primary = registerFauxProvider({ provider: "gov-primary" });
		const backup = registerFauxProvider({ provider: "gov-backup" });
		cleanups.push(() => {
			primary.unregister();
			backup.unregister();
		});

		const governor = new ProviderGovernor({
			maxConcurrentPerProvider: 4,
			failureThreshold: 2,
			baseCooldownMs: 100,
			maxCooldownMs: 400,
			now: () => nowMs,
		});
		const primaryKey = `${primary.getModel().provider}/${primary.getModel().id}`;

		// 1) 连续两次 503 触发熔断器 open
		primary.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 upstream down" }),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 upstream down" }),
		]);
		backup.setResponses([
			fauxAssistantMessage("backup-1"),
			fauxAssistantMessage("backup-2"),
			fauxAssistantMessage("backup-3"),
		]);

		let primaryCalls = 0;
		const router = new ModelRouter({
			primary: primary.getModel(),
			fallbacks: [backup.getModel()],
			failureThreshold: 2,
			cooldownMs: 100,
			now: () => nowMs,
		});
		const routed = createRoutedStream({
			router,
			governor,
			getApiKey: () => "fake-key",
			onAttempt: (attempt) => {
				if (attempt.provider === "gov-primary") primaryCalls++;
			},
			dispatch: (model, context, options) => {
				const fn = model.provider === "gov-primary" ? primary : backup;
				return primary.getModel().api === model.api
					? createStreamForFaux(fn, model, context, options)
					: createStreamForFaux(fn, model, context, options);
			},
		});

		// 两次跨请求打到 primary 后，governor 应当进入 open
		const s1 = await routed(primary.getModel(), { messages: [] });
		for await (const _ of s1) {
		}
		const s2 = await routed(primary.getModel(), { messages: [] });
		for await (const _ of s2) {
		}
		expect(primaryCalls).toBe(2);
		expect(governor.snapshot().circuits[primaryKey]?.state).toBe("open");

		// 冷却期内直接跳过 primary，打到 backup，不再请求 primary
		const s3 = await routed(primary.getModel(), { messages: [] });
		for await (const _ of s3) {
		}
		expect((await s3.result()).provider).toBe("gov-backup");
		expect(primaryCalls).toBe(2);

		// 冷却期结束后进入 half-open：仅允许 1 个并发探针，其余并发直接返回 allowed: false
		nowMs += 101;
		const probe1 = governor.canAttempt(primaryKey);
		const probe2 = governor.canAttempt(primaryKey);
		expect(probe1).toEqual({ allowed: true, state: "half-open", isProbe: true });
		expect(probe2).toEqual({ allowed: false, state: "half-open", isProbe: false });

		// 探针失败 -> 指数退避翻倍为 200ms
		governor.recordFailure(primaryKey, true);
		expect(governor.canAttempt(primaryKey)).toMatchObject({ allowed: false, state: "open", retryAfterMs: 200 });

		// 再等 200ms 探针成功 -> 回到 closed
		nowMs += 200;
		expect(governor.canAttempt(primaryKey)).toEqual({ allowed: true, state: "half-open", isProbe: true });
		governor.recordSuccess(primaryKey);
		expect(governor.canAttempt(primaryKey)).toEqual({ allowed: true, state: "closed", isProbe: false });
	});

	it("McpManager 单 server maxConcurrentCalls 并发舱壁限制在途调用上限", async () => {
		const root = tempRoot();
		const script = join(root, "bulkhead-mcp.mjs");
		writeFileSync(
			script,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let active = 0;
let peak = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } });
    return;
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: [{ name: "work", description: "slow work", inputSchema: { type: "object", properties: {} } }] },
    });
    return;
  }
  if (msg.method === "tools/call") {
    active++;
    peak = Math.max(peak, active);
    setTimeout(() => {
      const observedPeak = peak;
      active--;
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(observedPeak) }] } });
    }, 35);
  }
});
`,
			"utf8",
		);
		const servers = loadMcpServerConfigs({
			LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
				bh: {
					transport: "stdio",
					command: process.execPath,
					args: [script],
					capabilities: ["mcp:read"],
					readOnlyTools: ["work"],
					maxConcurrentCalls: 2,
				},
			}),
		});
		const manager = createMcpManager(servers);
		await manager.start();
		cleanups.push(() => manager.close());

		const tool = manager.getToolsForChannel("C1")[0];
		const results = await Promise.all(Array.from({ length: 6 }, (_, i) => tool.execute(`c-${i}`, {})));
		const observedPeaks = results.map((r) => Number((r.content[0] as { type: "text"; text: string }).text));
		expect(Math.max(...observedPeaks)).toBeLessThanOrEqual(2);
	});
});

import { type Api, type Context, type Model, type SimpleStreamOptions, streamSimple } from "@mariozechner/pi-ai";

function createStreamForFaux(
	_provider: ReturnType<typeof registerFauxProvider>,
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
) {
	return streamSimple(model, context, options);
}
