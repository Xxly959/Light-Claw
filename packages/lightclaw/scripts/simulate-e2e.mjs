#!/usr/bin/env node
/**
 * 端到端全链路仿真脚本（零真实凭证、零外部收费 API）：
 * 串联测试：
 * 1. stdio MCP Server + Streamable HTTP MCP Server（SSE + Mcp-Session-Id + Bearer + DELETE）
 * 2. MCP 只读白名单直通 + 写操作一次性参数绑定 /approve 闭环（含审批后单次放行与再次拦截）
 * 3. SQLite WAL 审计双写 + FTS5 中英双语冷归档检索（memory_search）
 * 4. 12 频道并发突发 + GlobalRunScheduler(maxConcurrentRuns=3) + 共享 ProviderGovernor 三态熔断切换
 * 5. Ops HTTP 控制面（真实 TCP fetch 探测 /healthz, /readyz, /metrics, /api/v1/status|mcp|audit）
 * 6. lightclaw-audit --stats CLI + 优雅停机（HTTP MCP DELETE、端口关闭、文件锁释放）
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@mariozechner/pi-ai";
import { createAgentRunner } from "../src/agent.ts";
import { loadConfigForDiagnostics } from "../src/config.ts";
import { inspectLocalHealth } from "../src/health.ts";
import { createLightClawRuntime } from "../src/runtime.ts";

const root = mkdtempSync(join(tmpdir(), "lightclaw-e2e-sim-"));
const workDir = join(root, "work");
const controlDir = join(root, "control");
mkdirSync(workDir, { recursive: true });

let httpMcpServer;
let primaryProvider;
let backupProvider;
let runtime;

try {
	// 1. 启动本地 stdio MCP Server（只读文档查询）
	const stdioScript = join(root, "sim-stdio-mcp.mjs");
	writeFileSync(
		stdioScript,
		`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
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
      result: {
        tools: [
          {
            name: "lookup",
            description: "Lookup local runbook doc",
            inputSchema: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "tools/call") {
    const topic = String(msg.params?.arguments?.topic ?? "");
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "stdio-doc:" + topic }] } });
  }
});
`,
		"utf8",
	);

	// 2. 启动本地 Streamable HTTP MCP Server（Bearer + Mcp-Session-Id + SSE + DELETE）
	let httpSessionId = "sim-http-sess-1";
	const deletedSessions = [];
	const createdIssues = [];
	httpMcpServer = createServer(async (req, res) => {
		if (req.headers.authorization !== "Bearer sim-mcp-secret") {
			res.writeHead(401, { "Content-Type": "text/plain" });
			res.end("unauthorized");
			return;
		}
		if (req.method === "DELETE") {
			if (typeof req.headers["mcp-session-id"] === "string") {
				deletedSessions.push(req.headers["mcp-session-id"]);
			}
			res.writeHead(200);
			res.end();
			return;
		}
		const chunks = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (msg.method === "initialize") {
			res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": httpSessionId });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
				}),
			);
			return;
		}
		if (req.headers["mcp-session-id"] !== httpSessionId) {
			res.writeHead(404);
			res.end("session expired");
			return;
		}
		if (msg.method === "notifications/initialized") {
			res.writeHead(202);
			res.end();
			return;
		}
		if (msg.method === "tools/list") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						tools: [
							{
								name: "list_issues",
								description: "List tracker issues",
								inputSchema: { type: "object", properties: {} },
							},
							{
								name: "create_issue",
								description: "Create external issue",
								inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
							},
						],
					},
				}),
			);
			return;
		}
		if (msg.method === "tools/call") {
			const name = msg.params?.name;
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			if (name === "list_issues") {
				res.end(
					`data: ${JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: { content: [{ type: "text", text: JSON.stringify(["ISS-1", "ISS-2"]) }] },
					})}\n\n`,
				);
				return;
			}
			if (name === "create_issue") {
				const title = String(msg.params?.arguments?.title ?? "");
				createdIssues.push(title);
				res.end(
					`data: ${JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: { content: [{ type: "text", text: `created:${title}` }] },
					})}\n\n`,
				);
				return;
			}
			res.end(
				`data: ${JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32601, message: "unknown tool" },
				})}\n\n`,
			);
		}
	});
	await new Promise((resolve) => httpMcpServer.listen(0, "127.0.0.1", resolve));
	const mcpPort = httpMcpServer.address().port;

	// 3. 准备冷归档历史数据（供 SQLite FTS5 memory_search 验证）
	const memChannelDir = join(workDir, "C-mem");
	mkdirSync(memChannelDir, { recursive: true });
	const logEntries = Array.from({ length: 120 }, (_, i) => ({
		date: "2026-12-01",
		ts: String(i + 1),
		userName: i % 2 === 0 ? "alice" : "bob",
		text:
			i === 77
				? "数据库 WAL 迁移方案端口 5432 与连接池上限配置"
				: `Routine engineering heartbeat #${i} batch-${i % 10}`,
	}));
	writeFileSync(join(memChannelDir, "log.jsonl"), `${logEntries.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

	// 4. 注册双 Faux 模型（sim-primary + sim-backup，零外部付费）
	primaryProvider = registerFauxProvider({ api: "faux-sim-primary", provider: "sim-primary" });
	backupProvider = registerFauxProvider({ api: "faux-sim-backup", provider: "sim-backup" });

	let primaryAttempts = 0;
	let backupAttempts = 0;
	let approvalTicketId;
	let mcpFlowAnswer = "";
	let memoryArchiveHitText = "";

	primaryProvider.setResponses([
		// Scenario 1 (C-mcp): read stdio + read HTTP SSE + blocked write
		fauxAssistantMessage(fauxToolCall("mcp__docs__lookup", { topic: "wal" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("mcp__tracker__list_issues", {}), { stopReason: "toolUse" }),
		(ctx) => {
			const serialized = JSON.stringify(ctx.messages);
			assert.ok(serialized.includes("stdio-doc:wal"), "expected stdio MCP tool output");
			assert.ok(serialized.includes("ISS-2"), "expected HTTP SSE MCP tool output");
			return fauxAssistantMessage(fauxToolCall("mcp__tracker__create_issue", { title: "fix-wal" }), {
				stopReason: "toolUse",
			});
		},
		(ctx) => {
			assert.ok(JSON.stringify(ctx.messages).includes("需要人工确认"), "write MCP must require approval");
			return fauxAssistantMessage("等待人工审批中");
		},
		// Scenario 1 continuation after /approve: retry create_issue -> allowed once -> second identical call blocked again
		fauxAssistantMessage(fauxToolCall("mcp__tracker__create_issue", { title: "fix-wal" }), {
			stopReason: "toolUse",
		}),
		(ctx) => {
			assert.ok(JSON.stringify(ctx.messages).includes("created:fix-wal"), "approved write MCP must succeed once");
			return fauxAssistantMessage(fauxToolCall("mcp__tracker__create_issue", { title: "fix-wal" }), {
				stopReason: "toolUse",
			});
		},
		(ctx) => {
			assert.ok(JSON.stringify(ctx.messages).includes("需要人工确认"), "consumed ticket must block second call");
			return fauxAssistantMessage("审批闭环验证完成");
		},
		// Scenario 2 (C-mem): cold archive FTS5 search
		fauxAssistantMessage(fauxToolCall("memory_search", { label: "查询归档", query: "WAL 5432", source: "archive" }), {
			stopReason: "toolUse",
		}),
		(ctx) => {
			const msgText = JSON.stringify(ctx.messages);
			assert.ok(msgText.includes("5432"), "expected FTS5 cold archive match");
			memoryArchiveHitText = "命中冷归档记录：5432";
			return fauxAssistantMessage(memoryArchiveHitText);
		},
		// Scenario 3 (12-channel burst): trigger 2x 429 rate limit to open shared ProviderGovernor circuit
		() => {
			primaryAttempts++;
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limit exceeded" });
		},
		() => {
			primaryAttempts++;
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limit exceeded" });
		},
	]);

	// Backup handles all burst channels once shared circuit opens
	backupProvider.setResponses(
		Array.from({ length: 16 }, () => () => {
			backupAttempts++;
			return fauxAssistantMessage("backup-handled-ok");
		}),
	);

	// 5. 构建真实配置并启动 createLightClawRuntime
	const config = loadConfigForDiagnostics({
		LIGHTCLAW_TRANSPORT: "feishu",
		LIGHTCLAW_CONTROL_DIR: controlDir,
		LIGHTCLAW_SQLITE_ENABLED: "true",
		LIGHTCLAW_MAX_CONCURRENT_RUNS: "3",
		LIGHTCLAW_MAX_WAITING_RUNS: "32",
		LIGHTCLAW_PROVIDER_MAX_CONCURRENCY: "4",
		LIGHTCLAW_OPS_HOST: "127.0.0.1",
		LIGHTCLAW_OPS_PORT: "0",
		LIGHTCLAW_OPS_AUTH_TOKEN: "sim-ops-token",
		LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
			docs: {
				transport: "stdio",
				command: process.execPath,
				args: [stdioScript],
				capabilities: ["mcp:read"],
				readOnlyTools: ["lookup"],
			},
			tracker: {
				transport: "http",
				url: `http://127.0.0.1:${mcpPort}/mcp`,
				capabilities: ["mcp:read", "mcp:write"],
				allowedTools: ["list_issues", "create_issue"],
				readOnlyTools: ["list_issues"],
				headers: { Authorization: "Bearer ${SIM_MCP_TOKEN}" },
				maxConcurrentCalls: 2,
			},
		}),
	});

	process.env.SIM_MCP_TOKEN = "sim-mcp-secret";

	let handlerRef;
	const postedMessages = [];
	const runCardViews = new Map();
	let nextCardId = 1;

	runtime = await createLightClawRuntime({
		config,
		workingDir: workDir,
		sandbox: { type: "host" },
		createTransport: (handler) => {
			handlerRef = handler;
			return {
				kind: "feishu",
				connectionStatus: () => "connected",
				start: async () => {},
				stop: async () => {},
				getUser: (id) => ({ id, userName: id, displayName: id }),
				getChannel: (id) => ({ id, name: id }),
				getAllUsers: () => [],
				getAllChannels: () => [],
				postMessage: async (channel, text) => {
					postedMessages.push({ channel, text });
					return `msg-${postedMessages.length}`;
				},
				updateMessage: async () => {},
				deleteMessage: async () => {},
				postInThread: async () => "thread-1",
				uploadFile: async () => {},
				logBotResponse: () => {},
				enqueueEvent: () => true,
				postRunCard: async (channel, view) => {
					const id = `card-${nextCardId++}`;
					runCardViews.set(id, { channel, view });
					if (view.approvals?.[0]) approvalTicketId = view.approvals[0].ticketId;
					return id;
				},
				patchRunCard: async (channel, messageId, view) => {
					runCardViews.set(messageId, { channel, view });
					if (view.approvals?.[0]) approvalTicketId = view.approvals[0].ticketId;
					if (channel === "C-mcp" && view.answerText) mcpFlowAnswer = view.answerText;
				},
			};
		},
		createRunner: (sb, ch, dir, cfg, goals, overrides) =>
			createAgentRunner(sb, ch, dir, cfg, goals, {
				...overrides,
				model: primaryProvider.getModel(),
				fallbackModels: [backupProvider.getModel()],
				apiKey: "sim-key",
				quiet: true,
			}),
	});

	await runtime.start();
	const opsBound = runtime.opsServer?.address;
	assert.ok(opsBound && opsBound.port > 0, "Ops HTTP server must bind to an ephemeral port");

	// 场景 1：MCP 只读直通 + 写操作 /approve 审批闭环
	await handlerRef.handleEvent(
		{ origin: "platform", type: "dm", channel: "C-mcp", ts: "1", user: "sim-user", text: "测试 MCP 读写与审批" },
		runtime.transport,
	);
	assert.ok(approvalTicketId, "create_issue must produce an approval ticket");

	await handlerRef.handleEvent(
		{
			origin: "platform",
			type: "dm",
			channel: "C-mcp",
			ts: "2",
			user: "sim-user",
			text: `/approve ${approvalTicketId}`,
		},
		runtime.transport,
	);
	assert.deepEqual(createdIssues, ["fix-wal"]);
	assert.ok(mcpFlowAnswer.includes("审批闭环验证完成"));

	// 场景 2：SQLite FTS5 冷归档检索
	await handlerRef.handleEvent(
		{ origin: "platform", type: "dm", channel: "C-mem", ts: "3", user: "sim-user", text: "检索 5432 端口方案" },
		runtime.transport,
	);
	assert.ok(memoryArchiveHitText.includes("5432"));
	const sqliteBeforeBurst = runtime.sqliteStore.stats();
	assert.ok(sqliteBeforeBurst.counts.archiveChunks > 0, "FTS5 archive_chunks must be populated");

	// 场景 3：12 频道同时突发并发 + 共享熔断器切换备用模型
	let observedPeakActive = 0;
	const sampler = setInterval(() => {
		observedPeakActive = Math.max(observedPeakActive, runtime.scheduler.snapshot().active);
	}, 2);
	try {
		await Promise.all(
			Array.from({ length: 12 }, (_, idx) =>
				handlerRef.handleEvent(
					{
						origin: "platform",
						type: "dm",
						channel: `C-burst-${idx}`,
						ts: String(100 + idx),
						user: "sim-user",
						text: `burst task ${idx}`,
					},
					runtime.transport,
				),
			),
		);
	} finally {
		clearInterval(sampler);
	}
	assert.ok(observedPeakActive <= 3, `expected peak active <= 3, got ${observedPeakActive}`);
	assert.ok(primaryAttempts <= 2, `shared circuit breaker must cap failing primary attempts <= 2, got ${primaryAttempts}`);
	assert.equal(backupAttempts, 12);

	// 场景 4：通过真实 TCP HTTP fetch 探测 Ops 控制面与 Prometheus /metrics
	const baseOpsUrl = `http://${opsBound.host}:${opsBound.port}`;
	const healthRes = await fetch(`${baseOpsUrl}/healthz`);
	const readyRes = await fetch(`${baseOpsUrl}/readyz`);
	const unauthMetrics = await fetch(`${baseOpsUrl}/metrics`);
	const metricsRes = await fetch(`${baseOpsUrl}/metrics`, {
		headers: { Authorization: "Bearer sim-ops-token" },
	});
	const statusRes = await fetch(`${baseOpsUrl}/api/v1/status`, {
		headers: { Authorization: "Bearer sim-ops-token" },
	});
	const mcpRes = await fetch(`${baseOpsUrl}/api/v1/mcp`, {
		headers: { Authorization: "Bearer sim-ops-token" },
	});
	const auditRes = await fetch(`${baseOpsUrl}/api/v1/audit?channel=C-mcp&limit=20`, {
		headers: { Authorization: "Bearer sim-ops-token" },
	});

	assert.equal(healthRes.status, 200);
	assert.equal(readyRes.status, 200);
	assert.equal(unauthMetrics.status, 401);
	assert.equal(metricsRes.status, 200);
	assert.equal(statusRes.status, 200);
	assert.equal(mcpRes.status, 200);
	assert.equal(auditRes.status, 200);

	const metricsText = await metricsRes.text();
	const statusJson = await statusRes.json();
	const mcpJson = await mcpRes.json();
	const auditJson = await auditRes.json();

	// 场景 5：运行 lightclaw-audit CLI 查询同一个 SQLite 审计库
	const tsxBin = fileURLToPath(new URL("../../../node_modules/.bin/tsx", import.meta.url));
	const auditCli = fileURLToPath(new URL("../src/audit/cli.ts", import.meta.url));
	const cliStatsOut = execFileSync(tsxBin, [auditCli, workDir, "--stats", "--json"], {
		encoding: "utf8",
		env: { ...process.env, LIGHTCLAW_CONTROL_DIR: controlDir, NODE_OPTIONS: "" },
	});
	const cliStats = JSON.parse(cliStatsOut.trim());

	// 场景 6：优雅停机，校验 HTTP MCP DELETE、Ops Server 关闭与文件锁释放
	await runtime.shutdown();
	runtime = undefined;
	const localHealthAfterStop = inspectLocalHealth(workDir, controlDir);

	assert.deepEqual(deletedSessions, [httpSessionId]);
	assert.equal(localHealthAfterStop.lock, "free");

	const sampleMetricLines = metricsText
		.split("\n")
		.filter(
			(line) =>
				line.startsWith("lightclaw_runs_total") ||
				line.startsWith("lightclaw_model_attempts_total") ||
				line.startsWith("lightclaw_tool_calls_total") ||
				line.startsWith("lightclaw_mcp_servers_status"),
		);

	console.log(
		JSON.stringify(
			{
				simulation: "PASSED",
				mcp: {
					servers: mcpJson.servers,
					createdIssues,
					approvalTicketId,
					deletedHttpSessions: deletedSessions,
					auditRecordsForMcpChannel: auditJson.total,
				},
				memoryFts5: {
					archiveChunks: sqliteBeforeBurst.counts.archiveChunks,
					hitSummary: memoryArchiveHitText,
				},
				concurrencyAndCircuitBreaker: {
					burstChannels: 12,
					maxConcurrentRunsLimit: 3,
					observedPeakActive,
					schedulerTotalAcquired: statusJson.scheduler.totalAcquired,
					primaryAttemptsBeforeCircuitOpen: primaryAttempts,
					backupHandledCount: backupAttempts,
					governorCircuits: statusJson.governor.circuits,
				},
				opsAndCli: {
					opsAddress: `${opsBound.host}:${opsBound.port}`,
					auditCliStats: cliStats,
					prometheusSamples: sampleMetricLines,
					lockAfterShutdown: localHealthAfterStop.lock,
				},
			},
			null,
			2,
		),
	);
} finally {
	delete process.env.SIM_MCP_TOKEN;
	await runtime?.shutdown().catch(() => {});
	primaryProvider?.unregister();
	backupProvider?.unregister();
	if (httpMcpServer) {
		await new Promise((resolve) => httpMcpServer.close(() => resolve()));
	}
	rmSync(root, { recursive: true, force: true });
}
