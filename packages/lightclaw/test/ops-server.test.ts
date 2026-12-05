import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentRunner } from "../src/agent.js";
import { type LightClawConfig, loadConfig, loadConfigForDiagnostics } from "../src/config.js";
import { InMemoryUserRateLimiter } from "../src/http/rate-limit.js";
import { MetricsRegistry } from "../src/ops/metrics.js";
import { normalizeHttpRoute, OpsHttpServer } from "../src/ops/server.js";
import { createLightClawRuntime } from "../src/runtime.js";
import { SqliteControlStore } from "../src/storage/sqlite-store.js";
import type { ChatEvent, ChatHandler, ChatTransport } from "../src/transport.js";

const roots: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-ops-"));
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

describe("MetricsRegistry 与 OpsHttpServer", () => {
	it("输出合规的 Prometheus 0.0.4 文本指标（Counter / Gauge / Histogram）", () => {
		const metrics = new MetricsRegistry();
		metrics.incCounter("lightclaw_runs_total", { stop_reason: 'stop"quote' }, 2);
		metrics.setGauge("lightclaw_active_runs", 3);
		metrics.observeHistogram("lightclaw_tool_duration_seconds", 0.04, { tool: "bash" });

		const text = metrics.renderPrometheus();
		expect(text).toContain("# TYPE lightclaw_runs_total counter");
		expect(text).toContain('lightclaw_runs_total{stop_reason="stop\\"quote"} 2');
		expect(text).toContain("lightclaw_active_runs 3");
		expect(text).toContain('lightclaw_tool_duration_seconds_bucket{tool="bash",le="0.05"} 1');
		expect(text).toContain('lightclaw_tool_duration_seconds_bucket{tool="bash",le="+Inf"} 1');
		expect(text).toContain("lightclaw_process_resident_memory_bytes");
	});

	it("非回环监听缺 authToken 拒绝启动，鉴权与全部只读 Ops 端点工作正常", () => {
		expect(
			() =>
				new OpsHttpServer({
					host: "0.0.0.0",
					port: 8080,
					getHealth: () => ({ ok: true, detail: {} }),
					getReady: () => ({ ready: true, detail: {} }),
					getStatus: () => ({}),
					getMetrics: () => "",
				}),
		).toThrow("LIGHTCLAW_OPS_AUTH_TOKEN");

		expect(() =>
			loadConfigForDiagnostics({
				LIGHTCLAW_OPS_HOST: "0.0.0.0",
				LIGHTCLAW_OPS_PORT: "9090",
			}),
		).toThrow("LIGHTCLAW_OPS_AUTH_TOKEN");
	});

	it("handleRequest 覆盖 healthz/readyz/metrics/status/audit/mcp 及 Bearer 鉴权", async () => {
		const store = new SqliteControlStore(":memory:");
		cleanups.push(() => store.close());
		store.insertToolAudit({
			ts: "2026-12-05T01:00:00.000Z",
			runId: "r1",
			channelId: "C1",
			toolCallId: "tc1",
			toolName: "read",
			capabilities: ["fs:read"],
			trust: "trusted",
			decision: "allow",
			argsDigest: "a".repeat(64),
			argsSummary: "read: README.md",
			outcome: "ok",
			durationMs: 4,
		});

		const metrics = new MetricsRegistry();
		metrics.setGauge("lightclaw_active_runs", 1);

		const ops = new OpsHttpServer({
			host: "127.0.0.1",
			port: 0,
			authToken: "ops-secret-token",
			getHealth: () => ({ ok: true, detail: { status: "ok", pid: 123 } }),
			getReady: () => ({ ready: false, detail: { ready: false, platform: "connecting" } }),
			getStatus: () => ({ scheduler: { active: 1, waiting: 0 } }),
			getMetrics: () => metrics.renderPrometheus(),
			queryAudit: (filter) => ({ ...store.queryToolAudit(filter), summary: store.summarizeToolAudit(filter) }),
			getMcpStatus: () => [
				{
					serverId: "docs",
					transport: "stdio",
					status: "connected",
					toolCount: 2,
					capabilities: ["mcp:read"],
					readOnlyToolCount: 2,
				},
			],
		});

		const h = await ops.handleRequest({ method: "GET", url: "/healthz", headers: {} });
		expect(h.status).toBe(200);

		const r = await ops.handleRequest({ method: "GET", url: "/readyz", headers: {} });
		expect(r.status).toBe(503);

		const unauth = await ops.handleRequest({ method: "GET", url: "/metrics", headers: {} });
		expect(unauth.status).toBe(401);

		const badAuth = await ops.handleRequest({
			method: "GET",
			url: "/api/v1/status",
			headers: { authorization: "Bearer wrong" },
		});
		expect(badAuth.status).toBe(401);

		const authHeaders = { authorization: "Bearer ops-secret-token" };
		const m = await ops.handleRequest({ method: "GET", url: "/metrics", headers: authHeaders });
		expect(m.status).toBe(200);
		expect(m.body).toContain("lightclaw_active_runs 1");

		const auditRes = await ops.handleRequest({
			method: "GET",
			url: "/api/v1/audit?channel=C1&tool=read&limit=10",
			headers: authHeaders,
		});
		expect(auditRes.status).toBe(200);
		const auditBody = JSON.parse(auditRes.body) as { total: number; records: Array<{ toolName: string }> };
		expect(auditBody.total).toBe(1);
		expect(auditBody.records[0].toolName).toBe("read");

		const mcpRes = await ops.handleRequest({ method: "GET", url: "/api/v1/mcp", headers: authHeaders });
		expect(JSON.parse(mcpRes.body).servers[0].serverId).toBe("docs");

		const postRes = await ops.handleRequest({ method: "POST", url: "/healthz", headers: {} });
		expect(postRes.status).toBe(405);
	});

	it("在独立子进程中通过真实 TCP node:http 与 fetch 验证 OpsHttpServer", () => {
		const script = `
import { OpsHttpServer } from "./src/ops/server.ts";
const ops = new OpsHttpServer({
  host: "127.0.0.1",
  port: 0,
  authToken: "wire-token",
  getHealth: () => ({ ok: true, detail: { status: "ok" } }),
  getReady: () => ({ ready: true, detail: { ready: true } }),
  getStatus: () => ({ ok: true }),
  getMetrics: () => "lightclaw_test_metric 1\\n",
});
const bound = await ops.start();
try {
  const r1 = await fetch("http://127.0.0.1:" + bound.port + "/healthz");
  const r2 = await fetch("http://127.0.0.1:" + bound.port + "/metrics");
  const r3 = await fetch("http://127.0.0.1:" + bound.port + "/metrics", {
    headers: { Authorization: "Bearer wire-token" },
  });
  console.log(JSON.stringify({
    healthStatus: r1.status,
    unauthMetrics: r2.status,
    authMetrics: r3.status,
    body: (await r3.text()).trim(),
  }));
} finally {
  await ops.stop();
}
`;
		const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
			encoding: "utf8",
			timeout: 10_000,
			env: { ...process.env, NODE_OPTIONS: "", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
		});
		expect(JSON.parse(output.trim())).toEqual({
			healthStatus: 200,
			unauthMetrics: 401,
			authMetrics: 200,
			body: "lightclaw_test_metric 1",
		});
	});

	it("createLightClawRuntime 集成 SQLite 审计落库、全局调度、指标统计与优雅关闭", async () => {
		const root = tempRoot();
		const work = join(root, "work");
		const control = join(root, "control");

		const provider = registerFauxProvider({ api: "faux-ops-rt", provider: "faux-ops-rt" });
		cleanups.push(() => provider.unregister());
		provider.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { label: "check", path: "missing.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("ops runtime ok"),
		]);

		const config: LightClawConfig = {
			transport: "slack",
			modelProvider: "unused",
			modelId: "unused",
			controlDir: control,
			sqliteEnabled: true,
			maxConcurrentRuns: 2,
			maxWaitingRuns: 10,
			maxGoalCycles: 8,
			maxGoalFailures: 2,
			maxStaleCycles: 2,
		};

		let handlerRef: ChatHandler | undefined;
		const sqliteExternal = new SqliteControlStore(join(control, "lightclaw-state.sqlite"));
		cleanups.push(() => sqliteExternal.close());

		const runtime = await createLightClawRuntime({
			config,
			workingDir: work,
			sandbox: { type: "host" },
			sqliteStore: sqliteExternal,
			createTransport: (handler) => {
				handlerRef = handler;
				const fakeTransport: ChatTransport = {
					kind: "slack",
					connectionStatus: () => "connected",
					start: async () => {},
					stop: async () => {},
					getUser: (id) => ({ id, userName: id, displayName: id }),
					getChannel: (id) => ({ id, name: id }),
					getAllUsers: () => [],
					getAllChannels: () => [],
					postMessage: async () => "m-1",
					updateMessage: async () => {},
					deleteMessage: async () => {},
					postInThread: async () => "t-1",
					uploadFile: async () => {},
					logBotResponse: () => {},
					enqueueEvent: () => true,
				};
				return fakeTransport;
			},
			createRunner: (sb, ch, dir, cfg, goals, overrides) =>
				createAgentRunner(sb, ch, dir, cfg, goals, {
					...overrides,
					model: provider.getModel(),
					apiKey: "faux-key",
					quiet: true,
				}),
		});

		await runtime.start();
		const event: ChatEvent = {
			origin: "platform",
			type: "dm",
			channel: "C-ops",
			ts: "1",
			user: "u1",
			text: "run ops check",
		};
		await handlerRef!.handleEvent(event, runtime.transport);
		await runtime.idle();

		const queried = sqliteExternal.queryToolAudit({ channel: "C-ops", tool: "read" });
		expect(queried.total).toBeGreaterThanOrEqual(1);
		expect(runtime.scheduler.snapshot().totalAcquired).toBe(1);
		expect(runtime.metrics.renderPrometheus()).toContain('lightclaw_runs_total{stop_reason="stop"} 1');

		await runtime.shutdown();
	});

	it("normalizeHttpRoute 归一化路由标签，并输出 HTTP/幂等/用户令牌桶限流(429) Prometheus 指标", async () => {
		expect(normalizeHttpRoute("/api/v1/sessions")).toBe("/api/v1/sessions");
		expect(normalizeHttpRoute("/api/v1/sessions/550e8400-e29b-41d4-a716-446655440000")).toBe("/api/v1/sessions/:id");
		expect(normalizeHttpRoute("/api/v1/sessions/sess-1/messages")).toBe("/api/v1/sessions/:id/messages");
		expect(normalizeHttpRoute("/not/a/real/path")).toBe("/unknown");

		let nowMs = 10_000;
		const limiter = new InMemoryUserRateLimiter({
			capacity: 2,
			refillPerSecond: 1,
			now: () => nowMs,
		});
		expect(limiter.consume("alice")).toMatchObject({ allowed: true, limit: 2, remaining: 1 });
		expect(limiter.consume("alice")).toMatchObject({ allowed: true, limit: 2, remaining: 0 });
		expect(limiter.consume("alice")).toMatchObject({ allowed: false, limit: 2, remaining: 0, retryAfterSeconds: 1 });
		expect(limiter.consume("bob")).toMatchObject({ allowed: true, limit: 2, remaining: 1 });
		nowMs += 1_100;
		expect(limiter.consume("alice")).toMatchObject({ allowed: true, limit: 2 });

		const root = tempRoot();
		const work = join(root, "work");
		const control = join(root, "control");
		const faux = registerFauxProvider({ api: "faux-metrics-rl", provider: "faux-metrics-rl" });
		cleanups.push(() => faux.unregister());
		faux.setResponses([() => fauxAssistantMessage("rate-limit ok", { stopReason: "stop" })]);

		const rt = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "http",
				LIGHTCLAW_CONTROL_DIR: control,
				LIGHTCLAW_DB_DRIVER: "sqlite",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_HTTP_HOST: "127.0.0.1",
				LIGHTCLAW_HTTP_PORT: "0",
				LIGHTCLAW_HTTP_API_KEYS: "lc_rl_alice_12345:alice,lc_rl_bob_12345:bob",
				LIGHTCLAW_OPS_AUTH_TOKEN: "ops-metrics-token",
				LIGHTCLAW_RATE_LIMIT_ENABLED: "true",
				LIGHTCLAW_RATE_LIMIT_CAPACITY: "3",
				LIGHTCLAW_RATE_LIMIT_REFILL_PER_SEC: "0.1",
			}),
			workingDir: work,
			sandbox: { type: "host" },
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: () => ({
				kind: "http",
				connectionStatus: () => "connected",
				start: async () => {},
				stop: async () => {},
				getUser: (id) => ({ id, userName: id, displayName: id }),
				getChannel: (id) => ({ id, name: id }),
				getAllUsers: () => [],
				getAllChannels: () => [],
				postMessage: async () => "m",
				updateMessage: async () => {},
				deleteMessage: async () => {},
				postInThread: async () => "t",
				uploadFile: async () => {},
				logBotResponse: () => {},
				enqueueEvent: () => false,
			}),
		});
		cleanups.push(() => rt.shutdown());
		const ops = rt.opsServer!;

		// Alice 第 1/2/3 次请求允许：创建会话 -> 发消息(miss) -> 重放(replay)
		const createRes = await ops.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: "Bearer lc_rl_alice_12345" },
			body: JSON.stringify({ title: "metrics" }),
		});
		expect(createRes.status).toBe(201);
		expect(createRes.headers["X-RateLimit-Limit"]).toBe("3");
		const sessionId = (JSON.parse(createRes.body) as { data: { id: string } }).data.id;

		const send1 = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: "Bearer lc_rl_alice_12345", "idempotency-key": "idem-m-1" },
			body: JSON.stringify({ content: "hello" }),
		});
		expect(send1.status).toBe(200);

		const sendReplay = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: "Bearer lc_rl_alice_12345", "idempotency-key": "idem-m-1" },
			body: JSON.stringify({ content: "hello" }),
		});
		expect(sendReplay.status).toBe(200);

		// Alice 第 4 次触发限流 429 + Retry-After；Bob 独立桶仍可放行
		const limited = await ops.handleRequest({
			method: "GET",
			url: "/api/v1/sessions",
			headers: { authorization: "Bearer lc_rl_alice_12345" },
		});
		expect(limited.status).toBe(429);
		expect(JSON.parse(limited.body).code).toBe("RATE_LIMITED");
		expect(Number(limited.headers["Retry-After"])).toBeGreaterThanOrEqual(1);

		const bobList = await ops.handleRequest({
			method: "GET",
			url: "/api/v1/sessions",
			headers: { authorization: "Bearer lc_rl_bob_12345" },
		});
		expect(bobList.status).toBe(200);

		const metricsRes = await ops.handleRequest({
			method: "GET",
			url: "/metrics",
			headers: { authorization: "Bearer ops-metrics-token" },
		});
		expect(metricsRes.status).toBe(200);
		const prom = metricsRes.body;
		expect(prom).not.toContain(sessionId);
		expect(prom).toContain('lightclaw_http_requests_total{method="POST",route="/api/v1/sessions",status="201"} 1');
		expect(prom).toContain(
			'lightclaw_http_requests_total{method="POST",route="/api/v1/sessions/:id/messages",status="200"} 2',
		);
		expect(prom).toContain('lightclaw_http_requests_total{method="GET",route="/api/v1/sessions",status="429"} 1');
		expect(prom).toContain(
			'lightclaw_http_request_duration_seconds_count{method="POST",route="/api/v1/sessions/:id/messages",status="200"} 2',
		);
		expect(prom).toContain('lightclaw_rate_limit_hits_total{result="allowed"} 4');
		expect(prom).toContain('lightclaw_rate_limit_hits_total{result="rejected"} 1');
		expect(prom).toContain('lightclaw_idempotency_hits_total{outcome="miss"} 1');
		expect(prom).toContain('lightclaw_idempotency_hits_total{outcome="replay"} 1');
	});

	it("真实 TCP SSE 流活跃连接数实时反映在 lightclaw_sse_active_connections 并在关闭后归零", () => {
		const root = tempRoot();
		const work = join(root, "work");
		const control = join(root, "control");

		const script = `
import { fauxAssistantMessage, registerFauxProvider } from "@mariozechner/pi-ai";
import { loadConfig } from "./src/config.ts";
import { createLightClawRuntime } from "./src/runtime.ts";

const faux = registerFauxProvider({ api: "faux-sse-gauge", provider: "faux-sse-gauge" });
let releaseStream;
const streamGate = new Promise((resolve) => { releaseStream = resolve; });
faux.setResponses([
  async () => {
    await streamGate;
    return fauxAssistantMessage("sse gauge done", { stopReason: "stop" });
  },
]);

const rt = await createLightClawRuntime({
  config: loadConfig({
    LIGHTCLAW_TRANSPORT: "http",
    LIGHTCLAW_CONTROL_DIR: ${JSON.stringify(control)},
    LIGHTCLAW_DB_DRIVER: "sqlite",
    LIGHTCLAW_LLM_MODE: "mock",
    LIGHTCLAW_HTTP_HOST: "127.0.0.1",
    LIGHTCLAW_HTTP_PORT: "0",
    LIGHTCLAW_HTTP_API_KEYS: "lc_gauge_key_12345:alice",
    LIGHTCLAW_OPS_AUTH_TOKEN: "ops-gauge-token",
  }),
  workingDir: ${JSON.stringify(work)},
  sandbox: { type: "host" },
  fauxProvider: faux,
  modelOverride: faux.getModel(),
  createTransport: () => ({
    kind: "http",
    connectionStatus: () => "connected",
    start: async () => {},
    stop: async () => {},
    getUser: (id) => ({ id, userName: id, displayName: id }),
    getChannel: (id) => ({ id, name: id }),
    getAllUsers: () => [],
    getAllChannels: () => [],
    postMessage: async () => "m",
    updateMessage: async () => {},
    deleteMessage: async () => {},
    postInThread: async () => "t",
    uploadFile: async () => {},
    logBotResponse: () => {},
    enqueueEvent: () => false,
  }),
});
await rt.start();
const addr = rt.opsServer.address;
const baseUrl = "http://" + addr.host + ":" + addr.port;
try {
  const created = await fetch(baseUrl + "/api/v1/sessions", {
    method: "POST",
    headers: { "Authorization": "Bearer lc_gauge_key_12345", "Content-Type": "application/json" },
    body: JSON.stringify({ title: "sse-gauge" }),
  });
  const sessionId = (await created.json()).data.id;

  const ssePromise = fetch(baseUrl + "/api/v1/sessions/" + sessionId + "/messages", {
    method: "POST",
    headers: { "Authorization": "Bearer lc_gauge_key_12345", "Content-Type": "application/json" },
    body: JSON.stringify({ content: "hold sse open", stream: true }),
  }).then(async (r) => ({ status: r.status, body: await r.text() }));

  // 轮询直到连接正式打开并观察到 lightclaw_sse_active_connections 1
  let duringValue = "";
  for (let i = 0; i < 30; i++) {
    const m = await fetch(baseUrl + "/metrics", { headers: { "Authorization": "Bearer ops-gauge-token" } });
    const text = await m.text();
    const match = text.match(/lightclaw_sse_active_connections (\\d+)/);
    if (match && Number(match[1]) >= 1) {
      duringValue = match[1];
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  releaseStream();
  const sseRes = await ssePromise;

  const afterMetrics = await (await fetch(baseUrl + "/metrics", { headers: { "Authorization": "Bearer ops-gauge-token" } })).text();
  const afterMatch = afterMetrics.match(/lightclaw_sse_active_connections (\\d+)/);
  const singleCountMatch = afterMetrics.match(/lightclaw_http_requests_total\\{method="POST",route="\\/api\\/v1\\/sessions\\/:id\\/messages",status="200"\\} (\\d+)/);
  console.log("__SSE_GAUGE__:" + JSON.stringify({
    sseStatus: sseRes.status,
    duringValue: Number(duringValue),
    afterValue: afterMatch ? Number(afterMatch[1]) : -1,
    httpCountForPostMessages: singleCountMatch ? Number(singleCountMatch[1]) : -1,
  }));
} finally {
  await rt.shutdown();
  faux.unregister();
}
`;
		const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
			encoding: "utf8",
			timeout: 15_000,
			env: { ...process.env, NODE_OPTIONS: "", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
		});
		const line = output
			.trim()
			.split("\n")
			.find((entry) => entry.startsWith("__SSE_GAUGE__:"));
		expect(line).toBeTruthy();
		expect(JSON.parse(line!.slice("__SSE_GAUGE__:".length))).toEqual({
			sseStatus: 200,
			duringValue: 1,
			afterValue: 0,
			httpCountForPostMessages: 1,
		});
	});
});
