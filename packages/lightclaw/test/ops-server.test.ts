import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentRunner } from "../src/agent.js";
import { type LightClawConfig, loadConfigForDiagnostics } from "../src/config.js";
import { MetricsRegistry } from "../src/ops/metrics.js";
import { OpsHttpServer } from "../src/ops/server.js";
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
});
