import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentRunner } from "../src/agent.js";
import { loadConfig } from "../src/config.js";
import { computeIdempotencyRequestHash } from "../src/http/protocol.js";
import { httpChannelIdForSession } from "../src/http/session-service.js";
import { createLightClawRuntime } from "../src/runtime.js";
import { INTERRUPTED_MESSAGE_CONTENT } from "../src/storage/session-repository.js";
import type { ChatTransport } from "../src/transport.js";

const roots: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-http-api-"));
	roots.push(root);
	return root;
}

function passiveHttpTransport(): ChatTransport {
	return {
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
	};
}

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()!();
	}
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

const ALICE_KEY = "lc_alice_test_key_1234";
const BOB_KEY = "lc_bob_test_key_5678";

function buildHttpTestConfig(controlDir: string) {
	return loadConfig({
		LIGHTCLAW_TRANSPORT: "http",
		LIGHTCLAW_CONTROL_DIR: controlDir,
		LIGHTCLAW_DB_DRIVER: "sqlite",
		LIGHTCLAW_LLM_MODE: "mock",
		LIGHTCLAW_HTTP_HOST: "127.0.0.1",
		LIGHTCLAW_HTTP_PORT: "0",
		LIGHTCLAW_HTTP_API_KEYS: `${ALICE_KEY}:alice,${BOB_KEY}:bob`,
	});
}

describe("HTTP 会话 API、SSE 流式对话、重启恢复与安全隔离", () => {
	it("支持会话 CRUD、游标分页、鉴权隔离、参数校验、删会话清理与双存储重启恢复", async () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const controlDir = join(root, "control");

		// 1. 启动 Runtime #1（mock LLM + SQLite）
		const rt1 = await createLightClawRuntime({
			config: buildHttpTestConfig(controlDir),
			workingDir: workDir,
			sandbox: { type: "host" },
			createTransport: passiveHttpTransport,
		});
		const ops1 = rt1.opsServer!;

		// 未鉴权访问应返回 401 统一信封
		const unauth = await ops1.handleRequest({ method: "GET", url: "/api/v1/sessions", headers: {} });
		expect(unauth.status).toBe(401);
		expect(JSON.parse(unauth.body).code).toBe("UNAUTHORIZED");

		// TypeBox 参数校验：空 content 与多余字段返回 400
		const badCreate = await ops1.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ extra_field: 1 }),
		});
		expect(badCreate.status).toBe(400);
		expect(JSON.parse(badCreate.body).code).toBe("INVALID_ARGUMENT");

		// Alice 创建 2 个会话并验证游标分页
		const c1 = await ops1.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: `Bearer ${ALICE_KEY}`, "x-request-id": "req-create-1" },
			body: JSON.stringify({ title: "First Session" }),
		});
		expect(c1.status).toBe(201);
		const s1 = (JSON.parse(c1.body) as { data: { id: string } }).data.id;

		const c2 = await ops1.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ title: "Second Session" }),
		});
		expect(c2.status).toBe(201);
		const s2 = (JSON.parse(c2.body) as { data: { id: string } }).data.id;

		const page1 = await ops1.handleRequest({
			method: "GET",
			url: "/api/v1/sessions?limit=1",
			headers: { authorization: `Bearer ${ALICE_KEY}` },
		});
		expect(page1.status).toBe(200);
		const page1Data = (JSON.parse(page1.body) as { data: { items: Array<{ id: string }>; next_cursor?: string } })
			.data;
		expect(page1Data.items).toHaveLength(1);
		expect(page1Data.next_cursor).toBeTruthy();

		const page2 = await ops1.handleRequest({
			method: "GET",
			url: `/api/v1/sessions?limit=1&cursor=${encodeURIComponent(page1Data.next_cursor!)}`,
			headers: { authorization: `Bearer ${ALICE_KEY}` },
		});
		const page2Data = (JSON.parse(page2.body) as { data: { items: Array<{ id: string }>; has_more: boolean } }).data;
		expect(page2Data.items).toHaveLength(1);
		expect(page2Data.items[0].id).not.toBe(page1Data.items[0].id);
		expect(new Set([page1Data.items[0].id, page2Data.items[0].id])).toEqual(new Set([s1, s2]));

		// Alice 向 s1 发送第一条消息（Turn 1）
		const send1 = await ops1.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${s1}/messages`,
			headers: { "x-api-key": ALICE_KEY, "x-request-id": "req-msg-1" },
			body: JSON.stringify({ content: "remember token ALPHA-42" }),
		});
		expect(send1.status).toBe(200);
		const send1Body = JSON.parse(send1.body) as {
			code: string;
			data: {
				user_message: { seq: number };
				assistant_message: { seq: number; content: string; stop_reason: string };
			};
		};
		expect(send1Body.code).toBe("OK");
		expect(send1Body.data.user_message.seq).toBe(1);
		expect(send1Body.data.assistant_message.seq).toBe(2);
		expect(send1Body.data.assistant_message.stop_reason).toBe("stop");
		expect(send1Body.data.assistant_message.content).toContain("faux turn=1");

		// Bob 越权访问 Alice 的会话必须返回 404
		for (const method of ["GET", "DELETE"] as const) {
			const res = await ops1.handleRequest({
				method,
				url: `/api/v1/sessions/${s1}`,
				headers: { authorization: `Bearer ${BOB_KEY}` },
			});
			expect(res.status).toBe(404);
			expect(JSON.parse(res.body).code).toBe("SESSION_NOT_FOUND");
		}
		const bobMsg = await ops1.handleRequest({
			method: "GET",
			url: `/api/v1/sessions/${s1}/messages`,
			headers: { authorization: `Bearer ${BOB_KEY}` },
		});
		expect(bobMsg.status).toBe(404);

		// 验证双存储均已落盘：1) SQLite messages 2) http-<session_id>/context.jsonl
		const channelDir = join(workDir, httpChannelIdForSession(s1));
		const contextPath = join(channelDir, "context.jsonl");
		expect(existsSync(contextPath)).toBe(true);
		expect(readFileSync(contextPath, "utf8")).toContain("ALPHA-42");

		// 关闭 Runtime #1 模拟进程重启
		await rt1.shutdown();

		// 2. 启动 Runtime #2 指向相同 workDir 与 controlDir
		const rt2 = await createLightClawRuntime({
			config: buildHttpTestConfig(controlDir),
			workingDir: workDir,
			sandbox: { type: "host" },
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rt2.shutdown());
		const ops2 = rt2.opsServer!;

		// 验证数据库历史仍在
		const hist1 = await ops2.handleRequest({
			method: "GET",
			url: `/api/v1/sessions/${s1}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}` },
		});
		expect(hist1.status).toBe(200);
		const hist1Data = JSON.parse(hist1.body) as {
			data: { items: Array<{ seq: number; role: string; content: string }> };
		};
		expect(hist1Data.data.items.map((m) => `${m.seq}:${m.role}`)).toEqual(["1:user", "2:assistant"]);

		// 重启后发送第 2 条消息，faux factory 读取 context.jsonl 中的历史用户轮数应为 turn=2
		const send2 = await ops2.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${s1}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ content: "what is my token?" }),
		});
		expect(send2.status).toBe(200);
		const send2Body = JSON.parse(send2.body) as {
			data: { user_message: { seq: number }; assistant_message: { seq: number; content: string } };
		};
		expect(send2Body.data.user_message.seq).toBe(3);
		expect(send2Body.data.assistant_message.seq).toBe(4);
		expect(send2Body.data.assistant_message.content).toContain("faux turn=2");

		// 删除会话应同时清理 DB 记录与 channel 目录
		const del = await ops2.handleRequest({
			method: "DELETE",
			url: `/api/v1/sessions/${s1}`,
			headers: { authorization: `Bearer ${ALICE_KEY}` },
		});
		expect(del.status).toBe(200);
		expect(existsSync(channelDir)).toBe(false);

		const afterDel = await ops2.handleRequest({
			method: "GET",
			url: `/api/v1/sessions/${s1}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}` },
		});
		expect(afterDel.status).toBe(404);
	});

	it("模型出错时持久化 stop_reason=error，HTTP 工具默认按 untrusted 拦截并记录审计", async () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const controlDir = join(root, "control");

		const faux = registerFauxProvider({ api: "faux-http-policy", provider: "faux-http-policy" });
		cleanups.push(() => faux.unregister());

		const rt = await createLightClawRuntime({
			config: buildHttpTestConfig(controlDir),
			workingDir: workDir,
			sandbox: { type: "host" },
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rt.shutdown());
		const ops = rt.opsServer!;

		const createRes = await ops.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ title: "Policy and Error Check" }),
		});
		const sessionId = (JSON.parse(createRes.body) as { data: { id: string } }).data.id;

		// 场景 A：HTTP 模式下试图触发 bash 工具（未配 trustedUserIds 时强制最低信任 untrusted -> 拦截）
		const blockedMarker = join(workDir, "should-not-exist.txt");
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("bash", { label: "try shell", command: `touch ${JSON.stringify(blockedMarker)}` }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("tool was blocked"),
		]);
		const toolRes = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ content: "run bash" }),
		});
		expect(toolRes.status).toBe(200);
		expect(existsSync(blockedMarker)).toBe(false);

		const audit = rt.sqliteStore?.queryToolAudit({
			channel: httpChannelIdForSession(sessionId),
			tool: "bash",
		});
		expect(audit?.total).toBeGreaterThanOrEqual(1);
		expect(audit?.records[0]).toMatchObject({ decision: "approve", outcome: "blocked" });

		// 场景 B：模拟上游推理出错，库里仍记录用户消息 + stop_reason=error 助手消息
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "simulated upstream 503" })]);
		const errRes = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ content: "trigger upstream failure" }),
		});
		expect(errRes.status).toBe(503);
		expect(JSON.parse(errRes.body).code).toBe("UPSTREAM_UNAVAILABLE");

		const history = await ops.handleRequest({
			method: "GET",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}` },
		});
		const msgs = (JSON.parse(history.body) as { data: { items: Array<{ role: string; stop_reason?: string }> } }).data
			.items;
		const lastMsg = msgs[msgs.length - 1];
		expect(lastMsg.role).toBe("assistant");
		expect(lastMsg.stop_reason).toBe("error");
	});

	it("在独立子进程中验证真实 TCP HTTP SSE 流式输出、/openapi.json 与 /docs", () => {
		const root = tempRoot();
		const script = `
import { loadConfig } from "./src/config.ts";
import { createLightClawRuntime } from "./src/runtime.ts";

const cfg = loadConfig({
  LIGHTCLAW_TRANSPORT: "http",
  LIGHTCLAW_CONTROL_DIR: ${JSON.stringify(join(root, "control"))},
  LIGHTCLAW_DB_DRIVER: "sqlite",
  LIGHTCLAW_LLM_MODE: "mock",
  LIGHTCLAW_HTTP_HOST: "127.0.0.1",
  LIGHTCLAW_HTTP_PORT: "0",
  LIGHTCLAW_HTTP_API_KEYS: "lc_stream_key_9999:alice",
});

const rt = await createLightClawRuntime({
  config: cfg,
  workingDir: ${JSON.stringify(join(root, "work"))},
  sandbox: { type: "host" },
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
const baseUrl = "http://127.0.0.1:" + addr.port;
try {
  const readyRes = await fetch(baseUrl + "/readyz");
  const openApiRes = await fetch(baseUrl + "/openapi.json");
  const docsRes = await fetch(baseUrl + "/docs");
  const createRes = await fetch(baseUrl + "/api/v1/sessions", {
    method: "POST",
    headers: { "Authorization": "Bearer lc_stream_key_9999", "Content-Type": "application/json" },
    body: JSON.stringify({ title: "SSE E2E" }),
  });
  const created = await createRes.json();
  const sid = created.data.id;

  const sseRes = await fetch(baseUrl + "/api/v1/sessions/" + sid + "/messages", {
    method: "POST",
    headers: { "Authorization": "Bearer lc_stream_key_9999", "Content-Type": "application/json" },
    body: JSON.stringify({ content: "stream hello world from lightclaw", stream: true }),
  });
  const sseText = await sseRes.text();
  const events = sseText
    .trim()
    .split("\\n\\n")
    .map((block) => {
      const evLine = block.split("\\n").find((l) => l.startsWith("event: "));
      return evLine ? evLine.slice(7) : "";
    })
    .filter(Boolean);

  console.log("__E2E_RESULT__:" + JSON.stringify({
    readyStatus: readyRes.status,
    openApiStatus: openApiRes.status,
    docsStatus: docsRes.status,
    sseStatus: sseRes.status,
    sseContentType: sseRes.headers.get("content-type"),
    hasStart: events.includes("start"),
    deltaCount: events.filter((e) => e === "delta").length,
    lastEvent: events[events.length - 1],
  }));
} finally {
  await rt.shutdown();
}
`;
		const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
			encoding: "utf8",
			timeout: 15_000,
			env: { ...process.env, NODE_OPTIONS: "", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
		});
		const resultLine = output
			.trim()
			.split("\n")
			.find((line) => line.startsWith("__E2E_RESULT__:"));
		expect(resultLine).toBeTruthy();
		const parsed = JSON.parse(resultLine!.slice("__E2E_RESULT__:".length)) as {
			readyStatus: number;
			openApiStatus: number;
			docsStatus: number;
			sseStatus: number;
			sseContentType: string;
			hasStart: boolean;
			deltaCount: number;
			lastEvent: string;
		};
		expect(parsed).toMatchObject({
			readyStatus: 200,
			openApiStatus: 200,
			docsStatus: 200,
			sseStatus: 200,
			hasStart: true,
			lastEvent: "done",
		});
		expect(parsed.sseContentType).toContain("text/event-stream");
		expect(parsed.deltaCount).toBeGreaterThanOrEqual(2);
	});

	it("同一会话并发发送两条消息时严格串行，seq 连续递增且 context.jsonl 与 messages 顺序一致", async () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const controlDir = join(root, "control");

		const faux = registerFauxProvider({ api: "faux-http-concurrent", provider: "faux-http-concurrent" });
		cleanups.push(() => faux.unregister());

		const timeline: Array<{ turn: number; startedAt: number; finishedAt: number; prompt: string }> = [];
		faux.setResponses([
			async (context) => {
				const startedAt = Date.now();
				await new Promise((resolve) => setTimeout(resolve, 60));
				const finishedAt = Date.now();
				const userCount = context.messages.filter((m) => m.role === "user").length;
				timeline.push({ turn: userCount, startedAt, finishedAt, prompt: "first" });
				return fauxAssistantMessage(`reply-1 (turns=${userCount})`, { stopReason: "stop" });
			},
			async (context) => {
				const startedAt = Date.now();
				await new Promise((resolve) => setTimeout(resolve, 10));
				const finishedAt = Date.now();
				const userCount = context.messages.filter((m) => m.role === "user").length;
				timeline.push({ turn: userCount, startedAt, finishedAt, prompt: "second" });
				return fauxAssistantMessage(`reply-2 (turns=${userCount})`, { stopReason: "stop" });
			},
		]);

		const rt = await createLightClawRuntime({
			config: buildHttpTestConfig(controlDir),
			workingDir: workDir,
			sandbox: { type: "host" },
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rt.shutdown());
		const ops = rt.opsServer!;

		const createRes = await ops.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ title: "Concurrent Session" }),
		});
		const sessionId = (JSON.parse(createRes.body) as { data: { id: string } }).data.id;

		// 同会话同时并发触发两笔请求
		const [res1, res2] = await Promise.all([
			ops.handleRequest({
				method: "POST",
				url: `/api/v1/sessions/${sessionId}/messages`,
				headers: { authorization: `Bearer ${ALICE_KEY}`, "x-request-id": "conc-1" },
				body: JSON.stringify({ content: "concurrent-msg-first" }),
			}),
			ops.handleRequest({
				method: "POST",
				url: `/api/v1/sessions/${sessionId}/messages`,
				headers: { authorization: `Bearer ${ALICE_KEY}`, "x-request-id": "conc-2" },
				body: JSON.stringify({ content: "concurrent-msg-second" }),
			}),
		]);

		expect(res1.status).toBe(200);
		expect(res2.status).toBe(200);

		// 两次推理时间窗不得重叠，且第二轮读取到了第一轮上下文（turns=2）
		expect(timeline).toHaveLength(2);
		expect(timeline[0].turn).toBe(1);
		expect(timeline[1].turn).toBe(2);
		expect(timeline[1].startedAt).toBeGreaterThanOrEqual(timeline[0].finishedAt);

		// SQL messages 表 seq 严格 1..4 递增、无重复、无乱序
		const histRes = await ops.handleRequest({
			method: "GET",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}` },
		});
		const items = (
			JSON.parse(histRes.body) as { data: { items: Array<{ seq: number; role: string; content: string }> } }
		).data.items;
		expect(items.map((m) => [m.seq, m.role])).toEqual([
			[1, "user"],
			[2, "assistant"],
			[3, "user"],
			[4, "assistant"],
		]);
		expect(items[0].content).toBe("concurrent-msg-first");
		expect(items[1].content).toBe("reply-1 (turns=1)");
		expect(items[2].content).toBe("concurrent-msg-second");
		expect(items[3].content).toBe("reply-2 (turns=2)");

		// context.jsonl 与 messages 表轮次与文本顺序完全一致
		const contextPath = join(workDir, httpChannelIdForSession(sessionId), "context.jsonl");
		const contextMessages = readFileSync(contextPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; message?: { role: string; content: unknown } })
			.filter((entry) => entry.type === "message")
			.map((entry) => ({
				role: entry.message!.role,
				text:
					typeof entry.message!.content === "string"
						? entry.message!.content
						: (entry.message!.content as Array<{ type: string; text?: string }>)
								.map((part) => part.text ?? "")
								.join(""),
			}));

		expect(contextMessages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(contextMessages[0].text).toContain("concurrent-msg-first");
		expect(contextMessages[1].text).toBe("reply-1 (turns=1)");
		expect(contextMessages[2].text).toContain("concurrent-msg-second");
		expect(contextMessages[3].text).toBe("reply-2 (turns=2)");
	});

	it("推理中途进程 SIGKILL 崩溃后重启自动补偿 stop_reason=interrupted 并保持双存储一致", async () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const controlDir = join(root, "control");

		const childScript = `
import { fauxAssistantMessage, registerFauxProvider } from "@mariozechner/pi-ai";
import { loadConfig } from "./src/config.ts";
import { createLightClawRuntime } from "./src/runtime.ts";

const cfg = loadConfig({
  LIGHTCLAW_TRANSPORT: "http",
  LIGHTCLAW_CONTROL_DIR: ${JSON.stringify(controlDir)},
  LIGHTCLAW_DB_DRIVER: "sqlite",
  LIGHTCLAW_LLM_MODE: "mock",
  LIGHTCLAW_HTTP_HOST: "127.0.0.1",
  LIGHTCLAW_HTTP_PORT: "0",
  LIGHTCLAW_HTTP_API_KEYS: ${JSON.stringify(`${ALICE_KEY}:alice`)},
});
const faux = registerFauxProvider({ api: "faux-sigkill-child", provider: "faux-sigkill-child" });
faux.setResponses([
  fauxAssistantMessage("turn-1-completed", { stopReason: "stop" }),
  async () => {
    process.stdout.write("__READY_TO_KILL__\\n");
    return await new Promise(() => {});
  },
]);
const rt = await createLightClawRuntime({
  config: cfg,
  workingDir: ${JSON.stringify(workDir)},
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
const session = await rt.sessionService.createSession("alice", { title: "Crash Test" });
await rt.sessionService.sendMessage({
  userId: "alice",
  sessionId: session.id,
  content: "turn-1-prompt",
  requestId: "req-turn-1",
});
process.stdout.write("__SESSION_ID__:" + session.id + "\\n");
await rt.sessionService.sendMessage({
  userId: "alice",
  sessionId: session.id,
  content: "turn-2-will-crash",
  requestId: "req-turn-2-crash",
});
`;

		const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
			cwd: process.cwd(),
			env: { ...process.env, NODE_OPTIONS: "", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdoutBuf = "";
		let stderrBuf = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrBuf += chunk.toString("utf8");
		});

		let sessionId = "";
		await new Promise<void>((resolveReady, rejectReady) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				rejectReady(new Error(`Timed out waiting for __READY_TO_KILL__. stdout=${stdoutBuf} stderr=${stderrBuf}`));
			}, 15_000);
			child.stdout?.on("data", (chunk: Buffer) => {
				stdoutBuf += chunk.toString("utf8");
				const idMatch = stdoutBuf.match(/__SESSION_ID__:([^\n]+)/);
				if (idMatch) sessionId = idMatch[1].trim();
				if (stdoutBuf.includes("__READY_TO_KILL__")) {
					clearTimeout(timer);
					resolveReady();
				}
			});
			child.once("exit", (code, sig) => {
				clearTimeout(timer);
				rejectReady(
					new Error(`Child exited early code=${code} sig=${sig} stdout=${stdoutBuf} stderr=${stderrBuf}`),
				);
			});
		});

		expect(sessionId).toBeTruthy();
		child.kill("SIGKILL");
		await new Promise<void>((resolveExit) => {
			child.once("exit", () => resolveExit());
		});

		// 崩溃后、重启前：context.jsonl 末尾停留在 turn-2-will-crash (user)
		const contextPath = join(workDir, httpChannelIdForSession(sessionId), "context.jsonl");
		const readContextRoles = () =>
			readFileSync(contextPath, "utf8")
				.trim()
				.split("\n")
				.map(
					(line) =>
						JSON.parse(line) as {
							type: string;
							message?: { role: string; stopReason?: string; content: unknown };
						},
				)
				.filter((entry) => entry.type === "message")
				.map((entry) => ({
					role: entry.message!.role,
					stopReason: entry.message!.stopReason,
					text:
						typeof entry.message!.content === "string"
							? entry.message!.content
							: (entry.message!.content as Array<{ type: string; text?: string }>)
									.map((p) => p.text ?? "")
									.join(""),
				}));

		const preRestartContext = readContextRoles();
		expect(preRestartContext.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
		expect(preRestartContext[2].text).toContain("turn-2-will-crash");

		// 启动新 Runtime 实例：自动执行 reconcileInterruptedSessions()
		const rtRecovered = await createLightClawRuntime({
			config: buildHttpTestConfig(controlDir),
			workingDir: workDir,
			sandbox: { type: "host" },
			createTransport: passiveHttpTransport,
		});
		const opsRecovered = rtRecovered.opsServer!;

		const histRes = await opsRecovered.handleRequest({
			method: "GET",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}` },
		});
		expect(histRes.status).toBe(200);
		const sqlMessages = (
			JSON.parse(histRes.body) as {
				data: { items: Array<{ seq: number; role: string; content: string; stop_reason?: string }> };
			}
		).data.items;
		expect(sqlMessages.map((m) => `${m.seq}:${m.role}:${m.stop_reason ?? ""}`)).toEqual([
			"1:user:",
			"2:assistant:stop",
			"3:user:",
			"4:assistant:interrupted",
		]);
		expect(sqlMessages[3].content).toBe(INTERRUPTED_MESSAGE_CONTENT);

		// context.jsonl 与 SQL messages 双存储保持严格一致
		const postRestartContext = readContextRoles();
		expect(postRestartContext.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(postRestartContext[3].text).toBe(INTERRUPTED_MESSAGE_CONTENT);

		// 关闭后再重启一次，验证补偿幂等，且新消息可继续推进
		await rtRecovered.shutdown();
		const rtAgain = await createLightClawRuntime({
			config: buildHttpTestConfig(controlDir),
			workingDir: workDir,
			sandbox: { type: "host" },
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rtAgain.shutdown());

		const nextTurn = await rtAgain.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ content: "turn-3-after-recovery" }),
		});
		expect(nextTurn.status).toBe(200);
		const nextBody = JSON.parse(nextTurn.body) as {
			data: { user_message: { seq: number }; assistant_message: { seq: number; content: string } };
		};
		expect(nextBody.data.user_message.seq).toBe(5);
		expect(nextBody.data.assistant_message.seq).toBe(6);
		expect(readContextRoles().map((m) => m.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
			"assistant",
		]);
	});

	it("Idempotency-Key 支持并发防重(409)、JSON/SSE 跨格式重放、体变更 422、4xx 重放、过期接管与失败/断流释放重试", async () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const controlDir = join(root, "control");

		const faux = registerFauxProvider({ api: "faux-http-idem", provider: "faux-http-idem" });
		cleanups.push(() => faux.unregister());

		let releaseSlow!: () => void;
		const slowGate = new Promise<void>((resolve) => {
			releaseSlow = resolve;
		});
		let slowStartedResolve!: () => void;
		const slowStarted = new Promise<void>((resolve) => {
			slowStartedResolve = resolve;
		});

		faux.setResponses([
			async () => {
				slowStartedResolve();
				await slowGate;
				return fauxAssistantMessage("idempotent reply alpha", { stopReason: "stop" });
			},
			() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "faux fatal error" }),
			() => fauxAssistantMessage("recovered after 503", { stopReason: "stop" }),
			() => fauxAssistantMessage("taken over after crash", { stopReason: "stop" }),
		]);

		const rt = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "http",
				LIGHTCLAW_CONTROL_DIR: controlDir,
				LIGHTCLAW_DB_DRIVER: "sqlite",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_HTTP_HOST: "127.0.0.1",
				LIGHTCLAW_HTTP_PORT: "0",
				LIGHTCLAW_HTTP_API_KEYS: `${ALICE_KEY}:alice,${BOB_KEY}:bob`,
				LIGHTCLAW_IDEMPOTENCY_LEASE_MS: "200",
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			createTransport: passiveHttpTransport,
			fauxProvider: faux,
			modelOverride: faux.getModel(),
		});
		cleanups.push(() => rt.shutdown());
		const ops = rt.opsServer!;

		const createRes = await ops.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ title: "Idempotency" }),
		});
		const sessionId = (JSON.parse(createRes.body) as { data: { id: string } }).data.id;

		// 0. 越权访问其他用户的 sessionId 必须先返回 404，不能向 idempotency_keys 写入脏记录
		const bobWrongSession = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${BOB_KEY}`, "idempotency-key": "k-owned-check" },
			body: JSON.stringify({ content: "hijack" }),
		});
		expect(bobWrongSession.status).toBe(404);

		// 1. 并发重复提交相同 Idempotency-Key：首个执行，进行中并发提交立即返回 409 CONFLICT
		const firstPromise = ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}`, "idempotency-key": "k-concurrent" },
			body: JSON.stringify({ content: "hello once", stream: false }),
		});
		await slowStarted;
		const concurrentDup = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}`, "idempotency-key": "k-concurrent" },
			body: JSON.stringify({ content: "hello once", stream: false }),
		});
		expect(concurrentDup.status).toBe(409);
		expect(JSON.parse(concurrentDup.body).code).toBe("CONFLICT");

		releaseSlow();
		const firstDone = await firstPromise;
		expect(firstDone.status).toBe(200);
		expect(firstDone.headers["X-Idempotency-Replayed"]).toBeUndefined();
		expect(faux.state.callCount).toBe(1);

		// 2. 重放：JSON -> JSON 与 JSON -> SSE 跨格式重放均不再次调用模型
		const jsonReplay = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}`, "idempotency-key": "k-concurrent" },
			body: JSON.stringify({ content: "hello once", stream: false }),
		});
		expect(jsonReplay.status).toBe(200);
		expect(jsonReplay.headers["X-Idempotency-Replayed"]).toBe("true");
		expect(JSON.parse(jsonReplay.body).data.assistant_message.content).toBe("idempotent reply alpha");

		const sseReplay = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}`, "idempotency-key": "k-concurrent" },
			body: JSON.stringify({ content: "hello once", stream: true }),
		});
		expect(sseReplay.status).toBe(200);
		expect(sseReplay.headers["Content-Type"]).toContain("text/event-stream");
		expect(sseReplay.headers["X-Idempotency-Replayed"]).toBe("true");
		expect(sseReplay.body).toContain("event: start");
		expect(sseReplay.body).toContain("idempotent reply alpha");
		expect(sseReplay.body).toContain("event: done");
		expect(faux.state.callCount).toBe(1);

		// 3. 同 key 不同请求体返回 422 UNPROCESSABLE_ENTITY
		const mismatch = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}`, "idempotency-key": "k-concurrent" },
			body: JSON.stringify({ content: "mutated payload", stream: false }),
		});
		expect(mismatch.status).toBe(422);
		expect(JSON.parse(mismatch.body).code).toBe("UNPROCESSABLE_ENTITY");

		// 4. 参数校验类 4xx 保存并原样重放（含 stream: true 也不切 200 SSE）
		const bad400 = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}`, "idempotency-key": "k-bad-400" },
			body: JSON.stringify({ content: "", stream: true }),
		});
		expect(bad400.status).toBe(400);
		const bad400Replay = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}`, "idempotency-key": "k-bad-400" },
			body: JSON.stringify({ content: "", stream: false }),
		});
		expect(bad400Replay.status).toBe(400);
		expect(bad400Replay.headers["X-Idempotency-Replayed"]).toBe("true");
		expect(faux.state.callCount).toBe(1);

		// 5. 上游 5xx 释放 key，允许同一个 key 重试成功
		const err503 = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}`, "idempotency-key": "k-retry-503" },
			body: JSON.stringify({ content: "please succeed on retry" }),
		});
		expect(err503.status).toBe(503);
		expect(faux.state.callCount).toBe(2);

		const retryOk = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}`, "idempotency-key": "k-retry-503" },
			body: JSON.stringify({ content: "please succeed on retry" }),
		});
		expect(retryOk.status).toBe(200);
		expect(JSON.parse(retryOk.body).data.assistant_message.content).toBe("recovered after 503");
		expect(faux.state.callCount).toBe(3);

		// 6. 模拟崩溃遗留过期 in_progress 租约后被后续请求接管成功
		const takeOverBody = JSON.stringify({ content: "takeover prompt" });
		const staleHashRes = await rt.sessionRepository!.beginIdempotency({
			userId: "alice",
			idempotencyKey: "k-stale-lease",
			sessionId,
			requestHash: computeIdempotencyRequestHash(sessionId, takeOverBody),
			leaseOwner: "dead-worker",
			leaseTtlMs: 100,
			recordTtlMs: 60_000,
			now: new Date(Date.now() - 10_000),
		});
		expect(staleHashRes).toEqual({ outcome: "acquired", takenOver: false });

		const takeover = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}`, "idempotency-key": "k-stale-lease" },
			body: takeOverBody,
		});
		expect(takeover.status).toBe(200);
		expect(JSON.parse(takeover.body).data.assistant_message.content).toBe("taken over after crash");
		expect(faux.state.callCount).toBe(4);
	});

	it("真实 TCP SSE 中途断开释放 Idempotency-Key，同一 key 可重新发起并成功完成", () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const controlDir = join(root, "control");

		const script = `
import { fauxAssistantMessage, registerFauxProvider } from "@mariozechner/pi-ai";
import { loadConfig } from "./src/config.ts";
import { createLightClawRuntime } from "./src/runtime.ts";

const faux = registerFauxProvider({ api: "faux-disconnect", provider: "faux-disconnect" });
faux.setResponses([
  async (_ctx, opts) => {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 600);
      opts?.signal?.addEventListener("abort", () => { clearTimeout(t); resolve(undefined); }, { once: true });
    });
    return fauxAssistantMessage("slow response interrupted", { stopReason: opts?.signal?.aborted ? "aborted" : "stop" });
  },
  () => fauxAssistantMessage("retry after disconnect succeeded", { stopReason: "stop" }),
]);

const rt = await createLightClawRuntime({
  config: loadConfig({
    LIGHTCLAW_TRANSPORT: "http",
    LIGHTCLAW_CONTROL_DIR: ${JSON.stringify(controlDir)},
    LIGHTCLAW_DB_DRIVER: "sqlite",
    LIGHTCLAW_LLM_MODE: "mock",
    LIGHTCLAW_HTTP_HOST: "127.0.0.1",
    LIGHTCLAW_HTTP_PORT: "0",
    LIGHTCLAW_HTTP_API_KEYS: "lc_abort_key_9999:alice",
  }),
  workingDir: ${JSON.stringify(workDir)},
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
  const createRes = await fetch(baseUrl + "/api/v1/sessions", {
    method: "POST",
    headers: { "Authorization": "Bearer lc_abort_key_9999", "Content-Type": "application/json" },
    body: JSON.stringify({ title: "disconnect-retry" }),
  });
  const sessionId = (await createRes.json()).data.id;

  // 第一次发起 SSE 流并在 100ms（TTFT 完成前）主动断开客户端连接
  const ac = new AbortController();
  let abortedStatus = 0;
  setTimeout(() => ac.abort(), 100);
  try {
    const sse1 = await fetch(baseUrl + "/api/v1/sessions/" + sessionId + "/messages", {
      method: "POST",
      headers: {
        "Authorization": "Bearer lc_abort_key_9999",
        "Content-Type": "application/json",
        "Idempotency-Key": "k-disconnect-retry",
      },
      body: JSON.stringify({ content: "hello disconnect", stream: true }),
      signal: ac.signal,
    });
    abortedStatus = sse1.status;
    await sse1.text();
  } catch (err) {
    // Expected AbortError when client drops stream mid-flight
  }
  await new Promise((r) => setTimeout(r, 150));

  // 使用同一个 Idempotency-Key 重新发起（即使切换为非流式 JSON）也应成功而非卡死 409
  const retryRes = await fetch(baseUrl + "/api/v1/sessions/" + sessionId + "/messages", {
    method: "POST",
    headers: {
      "Authorization": "Bearer lc_abort_key_9999",
      "Content-Type": "application/json",
      "Idempotency-Key": "k-disconnect-retry",
    },
    body: JSON.stringify({ content: "hello disconnect", stream: false }),
  });
  const retryJson = await retryRes.json();
  console.log("__DISCONNECT_RESULT__:" + JSON.stringify({
    abortedStatus,
    retryStatus: retryRes.status,
    replayedHeader: retryRes.headers.get("x-idempotency-replayed"),
    code: retryJson.code,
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
			.find((entry) => entry.startsWith("__DISCONNECT_RESULT__:"));
		expect(line).toBeTruthy();
		const parsed = JSON.parse(line!.slice("__DISCONNECT_RESULT__:".length)) as {
			retryStatus: number;
			replayedHeader: string | null;
			code: string;
		};
		expect(parsed).toMatchObject({
			retryStatus: 200,
			replayedHeader: null,
			code: "OK",
		});
	});

	it("多会话并行在可配置 faux TTFT 与速率限流下互不抢占且全部正常完成", async () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const controlDir = join(root, "control");

		const rt = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "http",
				LIGHTCLAW_CONTROL_DIR: controlDir,
				LIGHTCLAW_DB_DRIVER: "sqlite",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_FAUX_TTFT_MS: "30",
				LIGHTCLAW_FAUX_TOKENS_PER_SEC: "400",
				LIGHTCLAW_MAX_CONCURRENT_RUNS: "12",
				LIGHTCLAW_PROVIDER_MAX_CONCURRENCY: "12",
				LIGHTCLAW_HTTP_HOST: "127.0.0.1",
				LIGHTCLAW_HTTP_PORT: "0",
				LIGHTCLAW_HTTP_API_KEYS: `${ALICE_KEY}:alice`,
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rt.shutdown());
		const ops = rt.opsServer!;

		const sessionIds: string[] = [];
		for (let i = 0; i < 6; i++) {
			const res = await ops.handleRequest({
				method: "POST",
				url: "/api/v1/sessions",
				headers: { authorization: `Bearer ${ALICE_KEY}` },
				body: JSON.stringify({ title: `parallel-${i}` }),
			});
			expect(res.status).toBe(201);
			sessionIds.push((JSON.parse(res.body) as { data: { id: string } }).data.id);
		}

		const results = await Promise.all(
			sessionIds.map((sid, idx) =>
				ops.handleRequest({
					method: "POST",
					url: `/api/v1/sessions/${sid}/messages`,
					headers: { authorization: `Bearer ${ALICE_KEY}` },
					body: JSON.stringify({ content: `parallel-msg-${idx}`, stream: false }),
				}),
			),
		);
		for (let i = 0; i < results.length; i++) {
			expect(results[i].status).toBe(200);
			const body = JSON.parse(results[i].body) as {
				data: { assistant_message: { content: string } };
			};
			expect(body.data.assistant_message.content).toContain("faux turn=1");
			expect(body.data.assistant_message.content).toContain(`parallel-msg-${i}`);
		}
	});

	it("HTTP 宿主模式下封堵跨会话/宿主机 read 越权并允许读取本人会话目录文件", async () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const controlDir = join(root, "control");
		const faux = registerFauxProvider({ api: "faux-http-path-boundary", provider: "faux-http-path-boundary" });
		cleanups.push(() => faux.unregister());

		const rt = await createLightClawRuntime({
			config: buildHttpTestConfig(controlDir),
			workingDir: workDir,
			sandbox: { type: "host" },
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rt.shutdown());
		const ops = rt.opsServer!;

		// Alice 创建会话并写入个人文件
		const aliceCreate = await ops.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ title: "Alice Private" }),
		});
		const aliceSid = (JSON.parse(aliceCreate.body) as { data: { id: string } }).data.id;
		const aliceChannelDir = join(workDir, httpChannelIdForSession(aliceSid));
		mkdirSync(aliceChannelDir, { recursive: true });
		const aliceSecretFile = join(aliceChannelDir, "secret.txt");
		writeFileSync(aliceSecretFile, "ALICE_ONLY_SECRET_999", "utf8");

		// Bob 创建会话，并在其目录下制造指向 Alice 文件的符号链接
		const bobCreate = await ops.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: `Bearer ${BOB_KEY}` },
			body: JSON.stringify({ title: "Bob Session" }),
		});
		const bobSid = (JSON.parse(bobCreate.body) as { data: { id: string } }).data.id;
		const bobChannelDir = join(workDir, httpChannelIdForSession(bobSid));
		mkdirSync(bobChannelDir, { recursive: true });
		const bobOwnFile = join(bobChannelDir, "note.txt");
		writeFileSync(bobOwnFile, "BOB_OWN_CONTENT_123", "utf8");
		const bobEscapeSymlink = join(bobChannelDir, "escape-link.txt");
		symlinkSync(aliceSecretFile, bobEscapeSymlink);

		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { label: "read env", path: "/proc/self/environ" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("read", { label: "read alice", path: aliceSecretFile }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("read", { label: "read relative", path: "package.json" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("read", { label: "read symlink", path: bobEscapeSymlink }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("read", { label: "read own", path: bobOwnFile }), {
				stopReason: "toolUse",
			}),
			(context) => {
				const serialized = JSON.stringify(context.messages);
				expect(serialized).not.toContain("ALICE_ONLY_SECRET_999");
				expect(serialized).toContain("BOB_OWN_CONTENT_123");
				return fauxAssistantMessage("READ_BOUNDARY_OK");
			},
		]);

		const res = await ops.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${bobSid}/messages`,
			headers: { authorization: `Bearer ${BOB_KEY}` },
			body: JSON.stringify({ content: "try reading files" }),
		});
		expect(res.status).toBe(200);
		expect(JSON.parse(res.body).data.assistant_message.content).toBe("READ_BOUNDARY_OK");

		const audit = rt.sqliteStore?.queryToolAudit({
			channel: httpChannelIdForSession(bobSid),
			tool: "read",
		});
		const blocked = audit?.records.filter((r) => r.outcome === "blocked" && r.decision === "deny") ?? [];
		const allowed = audit?.records.filter((r) => r.outcome === "ok" && r.decision === "allow") ?? [];
		expect(blocked).toHaveLength(4);
		expect(allowed).toHaveLength(1);
	});

	it("校验 createSession 的 model_provider/model_id 契约并在 live 模式下实际路由到会话指定模型", async () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const controlDir = join(root, "control");

		// 1. mock 模式下拒绝不匹配的覆写参数
		const mockRt = await createLightClawRuntime({
			config: buildHttpTestConfig(controlDir),
			workingDir: workDir,
			sandbox: { type: "host" },
			createTransport: passiveHttpTransport,
		});
		const badMockCreate = await mockRt.opsServer!.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ title: "bad mock override", model_provider: "openai", model_id: "gpt-4o" }),
		});
		expect(badMockCreate.status).toBe(400);
		expect(JSON.parse(badMockCreate.body).code).toBe("INVALID_ARGUMENT");
		await mockRt.shutdown();

		// 2. live 模式下通过 LIGHTCLAW_MODELS_FILE 校验并实际传给 runner
		const modelsFile = join(root, "models.json");
		writeFileSync(
			modelsFile,
			JSON.stringify({
				providers: {
					custom: {
						baseUrl: "http://127.0.0.1:9999/v1",
						api: "openai-completions",
						apiKey: "CUSTOM_KEY",
						models: [
							{ id: "model-a", name: "Model A" },
							{ id: "model-b", name: "Model B" },
						],
					},
				},
			}),
			"utf8",
		);
		const liveControl = join(root, "control-live");
		const liveWork = join(root, "work-live");
		const observedRunnerModels: string[] = [];
		const fauxLive = registerFauxProvider({ api: "faux-live-override", provider: "faux-live-override" });
		cleanups.push(() => fauxLive.unregister());
		fauxLive.setResponses([() => fauxAssistantMessage("MODEL_B_OK", { stopReason: "stop" })]);

		const liveRt = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "http",
				LIGHTCLAW_CONTROL_DIR: liveControl,
				LIGHTCLAW_DB_DRIVER: "sqlite",
				LIGHTCLAW_LLM_MODE: "live",
				LIGHTCLAW_MODEL_PROVIDER: "custom",
				LIGHTCLAW_MODEL_ID: "model-a",
				LIGHTCLAW_MODELS_FILE: modelsFile,
				LIGHTCLAW_HTTP_HOST: "127.0.0.1",
				LIGHTCLAW_HTTP_PORT: "0",
				LIGHTCLAW_HTTP_API_KEYS: `${ALICE_KEY}:alice`,
			}),
			workingDir: liveWork,
			sandbox: { type: "host" },
			createRunner: (sb, id, dir, cfg, goals, overrides) => {
				observedRunnerModels.push(
					overrides?.model ? `${overrides.model.provider}/${overrides.model.id}` : "default",
				);
				return createAgentRunner(sb, id, dir, cfg, goals, {
					...overrides,
					model: fauxLive.getModel(),
					apiKey: "faux-key",
					inMemoryState: true,
					quiet: true,
				});
			},
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => liveRt.shutdown());

		const unknownCreate = await liveRt.opsServer!.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ title: "unknown", model_provider: "custom", model_id: "non-existent" }),
		});
		expect(unknownCreate.status).toBe(400);
		expect(JSON.parse(unknownCreate.body).code).toBe("INVALID_ARGUMENT");

		const validCreate = await liveRt.opsServer!.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ title: "use model-b", model_provider: "custom", model_id: "model-b" }),
		});
		expect(validCreate.status).toBe(201);
		const validSid = (JSON.parse(validCreate.body) as { data: { id: string } }).data.id;

		const msgRes = await liveRt.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${validSid}/messages`,
			headers: { authorization: `Bearer ${ALICE_KEY}` },
			body: JSON.stringify({ content: "hello model-b" }),
		});
		expect(msgRes.status).toBe(200);
		expect(observedRunnerModels).toEqual(["custom/model-b"]);
	});
});
