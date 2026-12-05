import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { httpChannelIdForSession } from "../src/http/session-service.js";
import { createLightClawRuntime } from "../src/runtime.js";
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
});
