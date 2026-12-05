import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	type FauxProviderRegistration,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
} from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentRunner } from "../src/agent.js";
import { resolveAuditDirectory } from "../src/audit/storage.js";
import type { LightClawConfig } from "../src/config.js";
import { loadConfigForDiagnostics } from "../src/config.js";
import { GoalStore } from "../src/goals/store.js";
import { buildIsolationReport } from "../src/isolation.js";
import { loadMcpServerConfigs } from "../src/mcp/config.js";
import { createMcpManager } from "../src/mcp/manager.js";
import { StreamableHttpMcpTransport } from "../src/mcp/transport-http.js";
import { StdioMcpTransport } from "../src/mcp/transport-stdio.js";
import { ApprovalStore } from "../src/policy/approvals.js";
import { handleApprovalCommand } from "../src/policy/commands.js";
import { createLightClawRuntime } from "../src/runtime.js";
import { ChannelStore } from "../src/store.js";
import type { ChatContext, ChatEvent, ChatHandler, ChatTransport } from "../src/transport.js";

const roots: string[] = [];
const providers: FauxProviderRegistration[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-mcp-int-"));
	roots.push(root);
	return root;
}

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()!();
	}
	for (const provider of providers.splice(0)) provider.unregister();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeMockStdioServer(root: string): string {
	const scriptPath = join(root, "mcp-int-server.mjs");
	const source = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
    });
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
            name: "read_doc",
            description: "Read documentation entry",
            inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
          },
          {
            name: "write_item",
            description: "Mutate external item",
            inputSchema: { type: "object", properties: { item: { type: "string" } }, required: ["item"] },
          },
          {
            name: "big_dump",
            description: "Return >50KiB text payload",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    if (name === "read_doc") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "doc:" + String(args.query ?? "") }] },
      });
      return;
    }
    if (name === "write_item") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "written:" + String(args.item ?? "") }] },
      });
      return;
    }
    if (name === "big_dump") {
      const lines = Array.from({ length: 1200 }, (_, i) => "line-" + String(i) + "-" + "x".repeat(50)).join("\\n");
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: lines }] },
      });
    }
  }
});
`;
	writeFileSync(scriptPath, source, "utf8");
	return scriptPath;
}

function createChatContext(channelId: string, user: string, ts = "1") {
	const responses: string[] = [];
	const threads: string[] = [];
	const approvals: Array<{ ticketId: string; toolName: string; summary: string; reason: string }> = [];
	const ctx: ChatContext = {
		message: { text: "run mcp", rawText: "run mcp", user, userName: user, channel: channelId, ts, attachments: [] },
		channels: [{ id: channelId, name: channelId }],
		users: [{ id: user, userName: user, displayName: user }],
		respond: async (text) => {
			responses.push(text);
		},
		replaceMessage: async (text) => {
			responses.push(text);
		},
		respondInThread: async (text) => {
			threads.push(text);
		},
		setTyping: async () => {},
		uploadFile: async () => {},
		setWorking: async () => {},
		deleteMessage: async () => {},
		recordApprovalRequired: async (item) => {
			approvals.push(item);
		},
	};
	return { ctx, responses, threads, approvals };
}

function readToolAudit(workspaceDir: string) {
	const file = join(resolveAuditDirectory(workspaceDir), "tool-calls.jsonl");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map(
			(line) => JSON.parse(line) as { toolName: string; decision: string; outcome: string; capabilities: string[] },
		);
}

describe("MCP 权限裁决、审批票据、截断归档与隔离报告集成", () => {
	it("只读白名单直通，未列白名单工具强制一次性参数绑定审批并写入审计", async () => {
		const root = tempRoot();
		const workspace = join(root, "work");
		const control = join(root, "control");
		const channelId = "C-mcp";
		const channelDir = join(workspace, channelId);
		const script = writeMockStdioServer(root);

		const servers = loadMcpServerConfigs({
			LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
				demo: {
					transport: "stdio",
					command: process.execPath,
					args: [script],
					capabilities: ["mcp:read", "mcp:write"],
					readOnlyTools: ["read_doc", "big_dump"],
				},
			}),
		});
		const manager = createMcpManager(servers);
		await manager.start();
		cleanups.push(() => manager.close());

		const provider = registerFauxProvider({ api: "faux-mcp-1", provider: "faux-mcp-1" });
		providers.push(provider);

		const approvalStore = new ApprovalStore({ channelControlDir: join(control, channelId), channelId });
		const goals = new GoalStore({
			channelDir,
			controlChannelDir: join(control, channelId),
			limits: { maxCycles: 8, maxFailures: 2, maxStaleCycles: 2 },
		});
		const config: LightClawConfig = {
			transport: "slack",
			modelProvider: "unused",
			modelId: "unused",
			controlDir: control,
			maxGoalCycles: 8,
			maxGoalFailures: 2,
			maxStaleCycles: 2,
		};
		const archiveConfig = { channelDir, visibleChannelDir: channelDir };
		const runner = createAgentRunner({ type: "host" }, channelId, channelDir, config, goals, {
			model: provider.getModel(),
			apiKey: "faux-key",
			quiet: true,
			approvals: approvalStore,
			mcpTools: manager.getToolsForChannel(channelId, archiveConfig),
		});
		cleanups.push(() => runner.dispose());
		const store = new ChannelStore({ workingDir: workspace });

		// 1) Allowlisted read_doc runs without approval, write_item is blocked and creates a ticket.
		provider.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp__demo__read_doc", { query: "auth" }), { stopReason: "toolUse" }),
			(ctx) => {
				expect(ctx.systemPrompt).toContain("mcp__demo__read_doc (read-only)");
				expect(ctx.systemPrompt).toContain("mcp__demo__write_item (approval-required)");
				expect(JSON.stringify(ctx.messages)).toContain("doc:auth");
				return fauxAssistantMessage(fauxToolCall("mcp__demo__write_item", { item: "alpha" }), {
					stopReason: "toolUse",
				});
			},
			(ctx) => {
				expect(JSON.stringify(ctx.messages)).toContain("需要人工确认");
				return fauxAssistantMessage("awaiting approval");
			},
		]);

		const firstRun = createChatContext(channelId, "owner-1", "1");
		await runner.run(firstRun.ctx, store);
		expect(firstRun.approvals).toHaveLength(1);
		expect(firstRun.approvals[0].toolName).toBe("mcp__demo__write_item");

		const ticketId = firstRun.approvals[0].ticketId;
		const approved = handleApprovalCommand(`/approve ${ticketId}`, {
			approvals: approvalStore,
			userId: "owner-1",
			origin: "platform",
		});
		expect(approved.startRun).toBe(true);

		// 2) Altered argument is still blocked even though alpha was approved.
		provider.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp__demo__write_item", { item: "beta" }), { stopReason: "toolUse" }),
			(ctx) => {
				expect(JSON.stringify(ctx.messages)).toContain("需要人工确认");
				return fauxAssistantMessage("beta blocked");
			},
		]);
		await runner.run(createChatContext(channelId, "owner-1", "2").ctx, store);

		// 3) Exact approved argument runs once, then second identical call is blocked again (ticket consumed).
		provider.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp__demo__write_item", { item: "alpha" }), { stopReason: "toolUse" }),
			(ctx) => {
				expect(JSON.stringify(ctx.messages)).toContain("written:alpha");
				return fauxAssistantMessage(fauxToolCall("mcp__demo__write_item", { item: "alpha" }), {
					stopReason: "toolUse",
				});
			},
			(ctx) => {
				expect(JSON.stringify(ctx.messages)).toContain("需要人工确认");
				return fauxAssistantMessage("done");
			},
		]);
		await runner.run(createChatContext(channelId, "owner-1", "3").ctx, store);

		// 4) Large >50KiB output truncated and archived under scratch/.tool-logs/ with 0600 mode.
		let toolResultText = "";
		provider.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp__demo__big_dump", {}), { stopReason: "toolUse" }),
			(ctx) => {
				toolResultText = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("dumped");
			},
		]);
		await runner.run(createChatContext(channelId, "owner-1", "4").ctx, store);
		expect(toolResultText).toContain("Output truncated");
		const pathMatch = /Full output:\s+([^\s\]"]+)/.exec(toolResultText);
		expect(pathMatch).not.toBeNull();
		const archivePath = pathMatch![1];
		expect(archivePath).toContain(join(channelDir, "scratch", ".tool-logs", "lightclaw-mcp-"));
		expect(statSync(archivePath).mode & 0o777).toBe(0o600);

		const audits = readToolAudit(workspace);
		expect(
			audits.some((e) => e.toolName === "mcp__demo__read_doc" && e.decision === "allow" && e.outcome === "ok"),
		).toBe(true);
		expect(
			audits.some(
				(e) => e.toolName === "mcp__demo__write_item" && e.decision === "approve" && e.outcome === "blocked",
			),
		).toBe(true);
		expect(
			audits.some((e) => e.toolName === "mcp__demo__write_item" && e.decision === "allow" && e.outcome === "ok"),
		).toBe(true);
	});

	it("频道策略缺 mcp 能力时直接拒绝；不可信用户调用只读白名单也需审批；channels 隔离工具可见性", async () => {
		const root = tempRoot();
		const workspace = join(root, "work");
		const control = join(root, "control");
		const script = writeMockStdioServer(root);

		const servers = loadMcpServerConfigs({
			LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
				scoped: {
					transport: "stdio",
					command: process.execPath,
					args: [script],
					capabilities: ["mcp:read", "mcp:write"],
					readOnlyTools: ["read_doc"],
					channels: ["C-allowed"],
				},
			}),
		});
		const manager = createMcpManager(servers);
		await manager.start();
		cleanups.push(() => manager.close());

		expect(manager.getToolsForChannel("C-other")).toEqual([]);
		expect(manager.getToolsForChannel("C-allowed").length).toBe(3);

		const provider = registerFauxProvider({ api: "faux-mcp-2", provider: "faux-mcp-2" });
		providers.push(provider);

		// Channel with only mcp:read -> allowlisted read_doc allowed for trusted user, write_item denied.
		const channelDir = join(workspace, "C-allowed");
		const goals = new GoalStore({
			channelDir,
			controlChannelDir: join(control, basename(channelDir)),
			limits: { maxCycles: 8, maxFailures: 2, maxStaleCycles: 2 },
		});
		const approvalStore = new ApprovalStore({
			channelControlDir: join(control, "C-allowed"),
			channelId: "C-allowed",
		});
		const config: LightClawConfig = {
			transport: "slack",
			modelProvider: "unused",
			modelId: "unused",
			controlDir: control,
			trustedUserIds: ["trusted-u"],
			channelPolicyJson: JSON.stringify({ readonly_mcp: { caps: ["mcp:read"] } }),
			channelPolicyMapJson: JSON.stringify({ "C-allowed": "readonly_mcp" }),
			maxGoalCycles: 8,
			maxGoalFailures: 2,
			maxStaleCycles: 2,
		};
		const runner = createAgentRunner({ type: "host" }, "C-allowed", channelDir, config, goals, {
			model: provider.getModel(),
			apiKey: "faux-key",
			quiet: true,
			approvals: approvalStore,
			mcpTools: manager.getToolsForChannel("C-allowed"),
		});
		cleanups.push(() => runner.dispose());
		const store = new ChannelStore({ workingDir: workspace });

		// Trusted user: read_doc ok, write_item denied (missing mcp:write).
		provider.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp__scoped__read_doc", { query: "ok" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("mcp__scoped__write_item", { item: "nope" }), { stopReason: "toolUse" }),
			(ctx) => {
				const serialized = JSON.stringify(ctx.messages);
				expect(serialized).toContain("doc:ok");
				expect(serialized).toContain("频道策略未授予能力：mcp:write");
				return fauxAssistantMessage("checked");
			},
		]);
		await runner.run(createChatContext("C-allowed", "trusted-u", "10").ctx, store);

		// Untrusted user: even read_doc requires approval.
		const untrustedRun = createChatContext("C-allowed", "guest-u", "11");
		provider.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp__scoped__read_doc", { query: "ok" }), { stopReason: "toolUse" }),
			(ctx) => {
				expect(JSON.stringify(ctx.messages)).toContain("来源不可信");
				return fauxAssistantMessage("needs approval");
			},
		]);
		await runner.run(untrustedRun.ctx, store);
		expect(untrustedRun.approvals).toHaveLength(1);
	});

	it("部分 server 故障不阻塞健康 server、HTTP 404 会话过期自动单飞重连、isolation-report 输出 MCP 边界", async () => {
		const root = tempRoot();
		const script = writeMockStdioServer(root);

		let session = "http-s1";
		let calls = 0;
		const httpFetch: typeof fetch = async (_input, init) => {
			const headers = new Headers(init?.headers);
			if (init?.method === "DELETE") {
				return new Response(null, { status: 200 });
			}
			const msg = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
			if (msg.method === "initialize") {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
					}),
					{ status: 200, headers: { "Content-Type": "application/json", "Mcp-Session-Id": session } },
				);
			}
			if (headers.get("mcp-session-id") !== session) {
				return new Response("expired", { status: 404 });
			}
			if (msg.method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			if (msg.method === "tools/list") {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							tools: [
								{
									name: "ping_http",
									description: "HTTP ping",
									inputSchema: { type: "object", properties: {} },
								},
							],
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (msg.method === "tools/call") {
				calls++;
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: { content: [{ type: "text", text: `pong-${session}` }] },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("bad request", { status: 400 });
		};

		const faults: Array<{ serverId: string; error: string }> = [];
		const env = {
			LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
				broken: {
					transport: "stdio",
					command: join(root, "nonexistent-binary-xyz"),
					capabilities: ["mcp:read"],
				},
				good: {
					transport: "stdio",
					command: process.execPath,
					args: [script],
					capabilities: ["mcp:read"],
					readOnlyTools: ["read_doc"],
				},
				remote: {
					transport: "http",
					url: "https://mcp.local/mcp",
					capabilities: ["mcp:read"],
					readOnlyTools: ["ping_http"],
				},
			}),
		};
		const servers = loadMcpServerConfigs(env);
		const manager = createMcpManager(servers, {
			onServerFault: (serverId, error) => faults.push({ serverId, error }),
			createTransport: (cfg) =>
				cfg.transport === "http"
					? new StreamableHttpMcpTransport({
							url: cfg.url,
							headers: cfg.headers,
							defaultTimeoutMs: cfg.timeoutMs,
							fetchFn: httpFetch,
						})
					: new StdioMcpTransport({
							command: cfg.command,
							args: cfg.args,
							cwd: cfg.cwd,
							env: cfg.env,
							defaultTimeoutMs: cfg.timeoutMs,
						}),
		});
		await manager.start();
		cleanups.push(() => manager.close());

		expect(faults.some((f) => f.serverId === "broken")).toBe(true);
		expect(manager.status().find((s) => s.serverId === "broken")?.status).toBe("error");
		expect(manager.status().find((s) => s.serverId === "good")?.status).toBe("connected");
		expect(manager.status().find((s) => s.serverId === "remote")?.status).toBe("connected");

		// Simulate HTTP session expiry -> single-flight reconnect + single retry succeeds.
		session = "http-s2";
		const remoteTool = manager.getToolsForChannel("C1").find((t) => t.name === "mcp__remote__ping_http")!;
		const res = await remoteTool.execute("tc-1", {});
		expect((res.content[0] as { type: "text"; text: string }).text).toBe("pong-http-s2");
		expect(calls).toBe(1);

		const diagWork = join(root, "diag-work");
		mkdirSync(diagWork, { recursive: true });
		const diagConfig = loadConfigForDiagnostics({ ...env, LIGHTCLAW_POLICY_MODE: "off" });
		const report = await buildIsolationReport({
			workingDir: diagWork,
			sandbox: { type: "host" },
			controlDir: join(root, "diag-ctrl"),
			config: diagConfig,
		});
		expect(report.mcpServerCount).toBe(3);
		expect(report.findings.some((line) => line.includes("外部 MCP server"))).toBe(true);
		expect(report.findings.some((line) => line.includes("readOnlyTools 白名单"))).toBe(true);
		expect(report.findings.some((line) => line.includes("绕过审批"))).toBe(true);
	});

	it("createLightClawRuntime 自动启动、注入渠道 MCP 工具并在 shutdown 时关闭", async () => {
		const root = tempRoot();
		const work = join(root, "work");
		const control = join(root, "control");
		const script = writeMockStdioServer(root);

		const provider = registerFauxProvider({ api: "faux-mcp-rt", provider: "faux-mcp-rt" });
		providers.push(provider);
		provider.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp__rt__read_doc", { query: "runtime" }), { stopReason: "toolUse" }),
			(ctx) => {
				expect(JSON.stringify(ctx.messages)).toContain("doc:runtime");
				return fauxAssistantMessage("runtime mcp ok");
			},
		]);

		const config: LightClawConfig = {
			transport: "slack",
			modelProvider: "unused",
			modelId: "unused",
			controlDir: control,
			maxGoalCycles: 8,
			maxGoalFailures: 2,
			maxStaleCycles: 2,
			mcpServers: loadMcpServerConfigs({
				LIGHTCLAW_MCP_SERVERS_JSON: JSON.stringify({
					rt: {
						transport: "stdio",
						command: process.execPath,
						args: [script],
						capabilities: ["mcp:read"],
						readOnlyTools: ["read_doc"],
					},
				}),
			}),
		};

		const posted: string[] = [];
		let handlerRef: ChatHandler | undefined;
		const runtime = await createLightClawRuntime({
			config,
			workingDir: work,
			sandbox: { type: "host" },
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
					postMessage: async (_ch, text) => {
						posted.push(text);
						return `m-${posted.length}`;
					},
					updateMessage: async (_ch, _id, text) => {
						posted.push(text);
					},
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
		expect(runtime.mcpManager?.status()[0]).toMatchObject({ serverId: "rt", status: "connected", toolCount: 3 });

		const event: ChatEvent = {
			origin: "platform",
			type: "dm",
			channel: "C-rt",
			ts: "100",
			user: "u1",
			text: "check runtime mcp",
		};
		await handlerRef!.handleEvent(event, runtime.transport);
		await runtime.idle();
		expect(posted.some((msg) => msg.includes("runtime mcp ok"))).toBe(true);

		await runtime.shutdown();
		expect(runtime.mcpManager?.getToolsForChannel("C-rt")).toHaveLength(3);
		await expect(
			runtime.mcpManager!.getToolsForChannel("C-rt")[0].execute("tc-after-close", { query: "x" }),
		).rejects.toThrow("已关闭");
	});
});
