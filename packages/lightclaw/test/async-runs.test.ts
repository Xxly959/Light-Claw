import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentRunner } from "../src/agent.js";
import { loadConfig } from "../src/config.js";
import { normalizeHttpRoute } from "../src/ops/server.js";
import { InMemorySessionLock } from "../src/redis/session-lock.js";
import { createLightClawRuntime } from "../src/runtime.js";
import { SqliteControlStore, SqliteSessionRepository } from "../src/storage/sqlite-store.js";
import type { ChatTransport } from "../src/transport.js";

const cleanups: Array<() => Promise<void> | void> = [];
const roots: string[] = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-async-runs-"));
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

interface ParsedSseFrame {
	id: number;
	event: string;
	data: Record<string, unknown>;
}

function parseSseBody(raw: string): ParsedSseFrame[] {
	const frames: ParsedSseFrame[] = [];
	const blocks = raw
		.trim()
		.split(/\r?\n\r?\n/)
		.filter(Boolean);
	for (const block of blocks) {
		const lines = block.split(/\r?\n/);
		let id = -1;
		let event = "";
		let dataRaw = "";
		for (const line of lines) {
			if (line.startsWith("id: ")) id = Number(line.slice(4));
			else if (line.startsWith("event: ")) event = line.slice(7);
			else if (line.startsWith("data: ")) dataRaw = line.slice(6);
		}
		if (!event) continue;
		frames.push({
			id,
			event,
			data: dataRaw ? (JSON.parse(dataRaw) as Record<string, unknown>) : {},
		});
	}
	return frames;
}

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()!();
	}
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("第二阶段子项 2：异步长任务 runs、事件持久化与 SSE Last-Event-ID 断线续传", () => {
	it("POST /sessions/:id/runs 返回 202 并支持 Idempotency-Key、GET /runs/:id 查询与跨用户隔离", async () => {
		const root = tempRoot();
		const controlDir = join(root, "control");
		const workDir = join(root, "work");
		const faux = registerFauxProvider({
			api: "faux-async-basic",
			provider: "faux-async-basic",
			tokenSize: { min: 4, max: 6 },
			tokensPerSecond: 200,
		});
		cleanups.push(() => faux.unregister());

		const rt = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "http",
				LIGHTCLAW_CONTROL_DIR: controlDir,
				LIGHTCLAW_DB_DRIVER: "sqlite",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_HTTP_HOST: "127.0.0.1",
				LIGHTCLAW_HTTP_PORT: "0",
				LIGHTCLAW_HTTP_API_KEYS: "lc_alice_key:alice,lc_bob_key:bob",
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rt.shutdown());
		await rt.start();

		const createRes = await rt.opsServer!.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: "Bearer lc_alice_key" },
			body: JSON.stringify({ title: "Async Run Session" }),
		});
		expect(createRes.status).toBe(201);
		const sessionId = (JSON.parse(createRes.body) as { data: { id: string } }).data.id;

		// 1. POST /runs 立即返回 202 Accepted 与 run_id，支持 Idempotency-Key 重放与载荷冲突 422
		const runRes = await rt.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/runs`,
			headers: {
				authorization: "Bearer lc_alice_key",
				"idempotency-key": "async-run-key-1",
			},
			body: JSON.stringify({ content: "async background task hello" }),
		});
		expect(runRes.status).toBe(202);
		const runData = (
			JSON.parse(runRes.body) as { data: { id: string; run_id: string; status: string; session_id: string } }
		).data;
		expect(runData.run_id).toBe(runData.id);
		expect(runData.session_id).toBe(sessionId);
		expect(["queued", "running", "completed"]).toContain(runData.status);

		const replayRes = await rt.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/runs`,
			headers: {
				authorization: "Bearer lc_alice_key",
				"idempotency-key": "async-run-key-1",
			},
			body: JSON.stringify({ content: "async background task hello" }),
		});
		expect(replayRes.status).toBe(202);
		expect(replayRes.headers["X-Idempotency-Replayed"]).toBe("true");
		expect((JSON.parse(replayRes.body) as { data: { id: string } }).data.id).toBe(runData.id);

		const mismatchRes = await rt.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/runs`,
			headers: {
				authorization: "Bearer lc_alice_key",
				"idempotency-key": "async-run-key-1",
			},
			body: JSON.stringify({ content: "different prompt payload" }),
		});
		expect(mismatchRes.status).toBe(422);

		// 2. 等待后台任务完成并校验 GET /runs/:id、跨用户隔离及路由归一化/OpenAPI
		let finalRun: { status: string; user_message_seq?: number; assistant_message_seq?: number } | undefined;
		await expect
			.poll(
				async () => {
					const statusRes = await rt.opsServer!.handleRequest({
						method: "GET",
						url: `/api/v1/runs/${runData.id}`,
						headers: { authorization: "Bearer lc_alice_key" },
					});
					expect(statusRes.status).toBe(200);
					finalRun = (JSON.parse(statusRes.body) as { data: typeof finalRun }).data;
					return finalRun?.status;
				},
				{ timeout: 5_000, interval: 25 },
			)
			.toBe("completed");
		expect(finalRun).toMatchObject({
			status: "completed",
			user_message_seq: 1,
			assistant_message_seq: 2,
		});

		const bobGet = await rt.opsServer!.handleRequest({
			method: "GET",
			url: `/api/v1/runs/${runData.id}`,
			headers: { authorization: "Bearer lc_bob_key" },
		});
		expect(bobGet.status).toBe(404);
		expect(JSON.parse(bobGet.body)).toMatchObject({ code: "RUN_NOT_FOUND" });

		expect(normalizeHttpRoute(`/api/v1/sessions/${sessionId}/runs`)).toBe("/api/v1/sessions/:id/runs");
		expect(normalizeHttpRoute(`/api/v1/runs/${runData.id}`)).toBe("/api/v1/runs/:id");
		expect(normalizeHttpRoute(`/api/v1/runs/${runData.id}/events`)).toBe("/api/v1/runs/:id/events");

		const openApiRes = await rt.opsServer!.handleRequest({ method: "GET", url: "/openapi.json", headers: {} });
		const doc = JSON.parse(openApiRes.body) as { paths: Record<string, unknown> };
		expect(doc.paths["/api/v1/sessions/{session_id}/runs"]).toBeDefined();
		expect(doc.paths["/api/v1/runs/{run_id}"]).toBeDefined();
		expect(doc.paths["/api/v1/runs/{run_id}/events"]).toBeDefined();
	});

	it("delta 在内存聚合后批量落库，拼接结果与助手消息全文完全一致", async () => {
		const root = tempRoot();
		const controlDir = join(root, "control");
		const workDir = join(root, "work");
		const longReply = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_COALESCED_RESULT";
		const faux = registerFauxProvider({
			api: "faux-coalesce",
			provider: "faux-coalesce",
			tokenSize: { min: 1, max: 2 },
			tokensPerSecond: 1000,
		});
		cleanups.push(() => faux.unregister());
		faux.setResponses([() => fauxAssistantMessage(longReply, { stopReason: "stop" })]);

		const rt = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "http",
				LIGHTCLAW_CONTROL_DIR: controlDir,
				LIGHTCLAW_DB_DRIVER: "sqlite",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_HTTP_HOST: "127.0.0.1",
				LIGHTCLAW_HTTP_PORT: "0",
				LIGHTCLAW_HTTP_API_KEYS: "lc_alice_c:alice",
				LIGHTCLAW_RUN_DELTA_FLUSH_CHARS: "32",
				LIGHTCLAW_RUN_DELTA_FLUSH_MS: "50",
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rt.shutdown());
		await rt.start();

		const sessionId = (
			JSON.parse(
				(
					await rt.opsServer!.handleRequest({
						method: "POST",
						url: "/api/v1/sessions",
						headers: { authorization: "Bearer lc_alice_c" },
						body: JSON.stringify({ title: "Coalesce" }),
					})
				).body,
			) as { data: { id: string } }
		).data.id;

		const runId = (
			JSON.parse(
				(
					await rt.opsServer!.handleRequest({
						method: "POST",
						url: `/api/v1/sessions/${sessionId}/runs`,
						headers: { authorization: "Bearer lc_alice_c" },
						body: JSON.stringify({ content: "trigger coalesce" }),
					})
				).body,
			) as { data: { id: string } }
		).data.id;

		await expect
			.poll(
				async () =>
					(
						JSON.parse(
							(
								await rt.opsServer!.handleRequest({
									method: "GET",
									url: `/api/v1/runs/${runId}`,
									headers: { authorization: "Bearer lc_alice_c" },
								})
							).body,
						) as { data: { status: string } }
					).data.status,
				{ timeout: 5_000, interval: 20 },
			)
			.toBe("completed");

		const events = await rt.sessionRepository!.listRunEvents(runId, 0, 200);
		const deltaEvents = events.filter((ev) => ev.eventType === "delta");
		// 原生 1-2 char 切片会有 ~40+ chunk；按 32 字符合并后应显著收敛且文本零丢失
		expect(deltaEvents.length).toBeGreaterThanOrEqual(2);
		expect(deltaEvents.length).toBeLessThan(10);
		const reassembled = deltaEvents.map((ev) => (JSON.parse(ev.payloadJson) as { text: string }).text).join("");
		expect(reassembled).toBe(longReply);
	});

	it("真实 TCP SSE /runs/:id/events 支持运行中断流重连与 Last-Event-ID 无丢不重续传", () => {
		const root = tempRoot();
		const fullReply =
			"FIRST_PART_CHUNK_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ " +
			"SECOND_PART_CHUNK_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ " +
			"FINAL_PART_END";
		const script = `
import { fauxAssistantMessage, registerFauxProvider } from "@mariozechner/pi-ai";
import { loadConfig } from "./src/config.ts";
import { createLightClawRuntime } from "./src/runtime.ts";

function parseSse(raw) {
  return raw
    .trim()
    .split(/\\r?\\n\\r?\\n/)
    .filter(Boolean)
    .map((block) => {
      let id = -1;
      let event = "";
      let dataRaw = "";
      for (const line of block.split(/\\r?\\n/)) {
        if (line.startsWith("id: ")) id = Number(line.slice(4));
        else if (line.startsWith("event: ")) event = line.slice(7);
        else if (line.startsWith("data: ")) dataRaw = line.slice(6);
      }
      return { id, event, data: dataRaw ? JSON.parse(dataRaw) : {} };
    });
}

const fullReply = ${JSON.stringify(fullReply)};
const faux = registerFauxProvider({
  api: "faux-sse-resume-subproc",
  provider: "faux-sse-resume-subproc",
  tokenSize: { min: 4, max: 6 },
  tokensPerSecond: 35,
});
faux.setResponses([() => fauxAssistantMessage(fullReply, { stopReason: "stop" })]);

const rt = await createLightClawRuntime({
  config: loadConfig({
    LIGHTCLAW_TRANSPORT: "http",
    LIGHTCLAW_CONTROL_DIR: ${JSON.stringify(join(root, "control"))},
    LIGHTCLAW_DB_DRIVER: "sqlite",
    LIGHTCLAW_LLM_MODE: "mock",
    LIGHTCLAW_HTTP_HOST: "127.0.0.1",
    LIGHTCLAW_HTTP_PORT: "0",
    LIGHTCLAW_HTTP_API_KEYS: "lc_resume_key:alice",
    LIGHTCLAW_RUN_DELTA_FLUSH_CHARS: "20",
    LIGHTCLAW_RUN_DELTA_FLUSH_MS: "25",
  }),
  workingDir: ${JSON.stringify(join(root, "work"))},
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
const baseUrl = "http://127.0.0.1:" + rt.opsServer.address.port;
try {
  const createRes = await fetch(baseUrl + "/api/v1/sessions", {
    method: "POST",
    headers: { authorization: "Bearer lc_resume_key", "content-type": "application/json" },
    body: JSON.stringify({ title: "Resume TCP Test" }),
  });
  const sessionId = (await createRes.json()).data.id;

  const runCreateRes = await fetch(baseUrl + "/api/v1/sessions/" + sessionId + "/runs", {
    method: "POST",
    headers: { authorization: "Bearer lc_resume_key", "content-type": "application/json" },
    body: JSON.stringify({ content: "stream with resume" }),
  });
  const runId = (await runCreateRes.json()).data.id;

  // 第一次 SSE 订阅：收到第一个 delta 后主动断开连接，后台 run 必须继续完成
  const firstAbort = new AbortController();
  const firstFrames = [];
  const sseResp1 = await fetch(baseUrl + "/api/v1/runs/" + runId + "/events", {
    headers: { authorization: "Bearer lc_resume_key" },
    signal: firstAbort.signal,
  });
  const reader = sseResp1.body.getReader();
  const decoder = new TextDecoder();
  let partial = "";
  let gaugeDuringSse = -1;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    partial += decoder.decode(value, { stream: true });
    const sepIdx = partial.lastIndexOf("\\n\\n");
    if (sepIdx !== -1) {
      const readyChunk = partial.slice(0, sepIdx + 2);
      partial = partial.slice(sepIdx + 2);
      firstFrames.push(...parseSse(readyChunk));
      if (firstFrames.some((f) => f.event === "delta")) {
        const metricsSnap = rt.opsServer ? await (await fetch(baseUrl + "/metrics")).text() : "";
        const m = metricsSnap.match(/lightclaw_sse_active_connections (\\d+)/);
        gaugeDuringSse = m ? Number(m[1]) : -1;
        firstAbort.abort();
        break;
      }
    }
  }
  await reader.cancel().catch(() => {});

  const lastReceivedId = firstFrames[firstFrames.length - 1].id;
  const resumeRes = await fetch(baseUrl + "/api/v1/runs/" + runId + "/events", {
    headers: {
      authorization: "Bearer lc_resume_key",
      "Last-Event-ID": String(lastReceivedId),
    },
  });
  const resumedFrames = parseSse(await resumeRes.text());
  await new Promise((resolve) => setTimeout(resolve, 40));
  const metricsAfter = await (await fetch(baseUrl + "/metrics")).text();
  const afterMatch = metricsAfter.match(/lightclaw_sse_active_connections (\\d+)/);

  console.log("__RESUME_E2E__:" + JSON.stringify({
    runCreateStatus: runCreateRes.status,
    sse1Status: sseResp1.status,
    sse2Status: resumeRes.status,
    gaugeDuringSse,
    gaugeAfter: afterMatch ? Number(afterMatch[1]) : -1,
    firstFrames,
    resumedFrames,
  }));
} finally {
  await rt.shutdown();
  faux.unregister();
}
`;
		const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
			encoding: "utf8",
			timeout: 20_000,
			env: { ...process.env, NODE_OPTIONS: "", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
		});
		const line = output
			.trim()
			.split("\n")
			.find((entry) => entry.startsWith("__RESUME_E2E__:"));
		expect(line).toBeTruthy();
		const parsed = JSON.parse(line!.slice("__RESUME_E2E__:".length)) as {
			runCreateStatus: number;
			sse1Status: number;
			sse2Status: number;
			gaugeDuringSse: number;
			gaugeAfter: number;
			firstFrames: ParsedSseFrame[];
			resumedFrames: ParsedSseFrame[];
		};
		expect(parsed.runCreateStatus).toBe(202);
		expect(parsed.sse1Status).toBe(200);
		expect(parsed.sse2Status).toBe(200);
		expect(parsed.gaugeDuringSse).toBe(1);
		expect(parsed.gaugeAfter).toBe(0);
		expect(parsed.firstFrames[0]?.event).toBe("start");
		const lastReceivedId = parsed.firstFrames[parsed.firstFrames.length - 1]!.id;
		expect(lastReceivedId).toBeGreaterThanOrEqual(2);
		expect(parsed.resumedFrames.length).toBeGreaterThanOrEqual(2);
		expect(parsed.resumedFrames.every((frame) => frame.id > lastReceivedId)).toBe(true);
		expect(parsed.resumedFrames[parsed.resumedFrames.length - 1]?.event).toBe("done");

		const combined = [...parsed.firstFrames, ...parsed.resumedFrames];
		for (let i = 0; i < combined.length; i++) {
			expect(combined[i].id).toBe(i + 1);
		}
		const reconstructedText = combined
			.filter((frame) => frame.event === "delta")
			.map((frame) => String(frame.data.text ?? ""))
			.join("");
		expect(reconstructedText).toBe(fullReply);
	});

	it("崩溃后重连或重启：过期租约 run 标记为 interrupted 并写入终态 error，已完成 run 重启后仍可查与重放", async () => {
		const root = tempRoot();
		const controlDir = join(root, "control");
		const workDir = join(root, "work");
		const faux = registerFauxProvider({ api: "faux-run-crash", provider: "faux-run-crash" });
		cleanups.push(() => faux.unregister());

		const rt1 = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "http",
				LIGHTCLAW_CONTROL_DIR: controlDir,
				LIGHTCLAW_DB_DRIVER: "sqlite",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_HTTP_HOST: "127.0.0.1",
				LIGHTCLAW_HTTP_PORT: "0",
				LIGHTCLAW_HTTP_API_KEYS: "lc_crash_key:alice",
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: passiveHttpTransport,
		});
		await rt1.start();

		const sessionId = (
			JSON.parse(
				(
					await rt1.opsServer!.handleRequest({
						method: "POST",
						url: "/api/v1/sessions",
						headers: { authorization: "Bearer lc_crash_key" },
						body: JSON.stringify({ title: "Restart & Interrupted" }),
					})
				).body,
			) as { data: { id: string } }
		).data.id;

		// 1. 先完成一个正常的异步 run（验证重启后仍可查状态与事件）
		const completedRunId = (
			JSON.parse(
				(
					await rt1.opsServer!.handleRequest({
						method: "POST",
						url: `/api/v1/sessions/${sessionId}/runs`,
						headers: { authorization: "Bearer lc_crash_key" },
						body: JSON.stringify({ content: "completed before restart" }),
					})
				).body,
			) as { data: { id: string } }
		).data.id;
		await expect
			.poll(
				async () =>
					(
						JSON.parse(
							(
								await rt1.opsServer!.handleRequest({
									method: "GET",
									url: `/api/v1/runs/${completedRunId}`,
									headers: { authorization: "Bearer lc_crash_key" },
								})
							).body,
						) as { data: { status: string } }
					).data.status,
				{ timeout: 5_000, interval: 20 },
			)
			.toBe("completed");

		// 2. 插入一条已过期租约但模拟崩溃卡在 running 的 run + start/delta 事件（按需查询立刻识别并中断）
		const crashedRun = await rt1.sessionRepository!.createRun({
			sessionId,
			userId: "alice",
			requestId: "req-crashed-ondemand",
			inputContent: "crashed on-demand",
			ownerInstanceId: "dead-instance",
			leaseTtlMs: 1_000,
			now: new Date(Date.now() - 120_000),
		});
		await rt1.sessionRepository!.markRunRunning({
			runId: crashedRun.id,
			ownerInstanceId: "dead-instance",
			userMessageSeq: 3,
			leaseExpiresAt: new Date(Date.now() - 60_000),
		});
		await rt1.sessionRepository!.appendRunEvent({
			runId: crashedRun.id,
			eventType: "start",
			payloadJson: JSON.stringify({ request_id: "req-crashed-ondemand", session_id: sessionId }),
		});

		const onDemandRes = await rt1.opsServer!.handleRequest({
			method: "GET",
			url: `/api/v1/runs/${crashedRun.id}`,
			headers: { authorization: "Bearer lc_crash_key" },
		});
		expect(onDemandRes.status).toBe(200);
		expect(JSON.parse(onDemandRes.body).data).toMatchObject({
			id: crashedRun.id,
			status: "interrupted",
			stop_reason: "interrupted",
			error_code: "INTERRUPTED",
		});

		const replayInterrupted = await rt1.opsServer!.handleRequest({
			method: "GET",
			url: `/api/v1/runs/${crashedRun.id}/events?last_event_id=0`,
			headers: { authorization: "Bearer lc_crash_key" },
		});
		const interruptedFrames = parseSseBody(replayInterrupted.body);
		expect(interruptedFrames.map((f) => f.event)).toEqual(["start", "error"]);
		expect(interruptedFrames[1].data.stop_reason).toBe("interrupted");

		// 3. 再插入一条在进程重启时等待 startup reconcile 清理的孤儿 run
		const orphanRun = await rt1.sessionRepository!.createRun({
			sessionId,
			userId: "alice",
			requestId: "req-orphan-startup",
			inputContent: "orphan before restart",
			ownerInstanceId: "dead-instance-2",
			leaseTtlMs: 60_000,
		});
		await rt1.shutdown();

		const faux2 = registerFauxProvider({ api: "faux-run-restart2", provider: "faux-run-restart2" });
		cleanups.push(() => faux2.unregister());
		const rt2 = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "http",
				LIGHTCLAW_CONTROL_DIR: controlDir,
				LIGHTCLAW_DB_DRIVER: "sqlite",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_HTTP_HOST: "127.0.0.1",
				LIGHTCLAW_HTTP_PORT: "0",
				LIGHTCLAW_HTTP_API_KEYS: "lc_crash_key:alice",
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			fauxProvider: faux2,
			modelOverride: faux2.getModel(),
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rt2.shutdown());
		await rt2.start();

		const restartedCompleted = await rt2.opsServer!.handleRequest({
			method: "GET",
			url: `/api/v1/runs/${completedRunId}`,
			headers: { authorization: "Bearer lc_crash_key" },
		});
		expect(restartedCompleted.status).toBe(200);
		expect(JSON.parse(restartedCompleted.body).data.status).toBe("completed");

		const restartedEvents = await rt2.opsServer!.handleRequest({
			method: "GET",
			url: `/api/v1/runs/${completedRunId}/events?last_event_id=0`,
			headers: { authorization: "Bearer lc_crash_key" },
		});
		const completedFrames = parseSseBody(restartedEvents.body);
		expect(completedFrames[0].event).toBe("start");
		expect(completedFrames[completedFrames.length - 1].event).toBe("done");

		const restartedOrphan = await rt2.opsServer!.handleRequest({
			method: "GET",
			url: `/api/v1/runs/${orphanRun.id}`,
			headers: { authorization: "Bearer lc_crash_key" },
		});
		expect(JSON.parse(restartedOrphan.body).data.status).toBe("interrupted");
	});

	it("跨实例订阅降级轮询：app-1 创建并执行 run，app-2 通过数据库轮询实时推送及续传事件", async () => {
		const root = tempRoot();
		const workDir = join(root, "work");
		const sharedStore = new SqliteControlStore(":memory:");
		const sharedRepo = new SqliteSessionRepository(sharedStore);
		await sharedRepo.init();
		cleanups.push(() => sharedStore.close());

		const sharedLock = new InMemorySessionLock({ waitTimeoutMs: 5_000 });
		const replyText =
			"CROSS_INSTANCE_ALPHA_0123456789 " + "CROSS_INSTANCE_BETA_0123456789 " + "CROSS_INSTANCE_GAMMA_DONE";
		const faux = registerFauxProvider({
			api: "faux-cross-run",
			provider: "faux-cross-run",
			tokenSize: { min: 4, max: 6 },
			tokensPerSecond: 60,
		});
		cleanups.push(() => faux.unregister());
		faux.setResponses([() => fauxAssistantMessage(replyText, { stopReason: "stop" })]);

		const startApp = async (instanceId: string) => {
			const rt = await createLightClawRuntime({
				config: loadConfig({
					LIGHTCLAW_TRANSPORT: "http",
					LIGHTCLAW_INSTANCE_ID: instanceId,
					LIGHTCLAW_CONTROL_DIR: join(root, `control-${instanceId}`),
					LIGHTCLAW_DB_DRIVER: "sqlite",
					LIGHTCLAW_LLM_MODE: "mock",
					LIGHTCLAW_HTTP_HOST: "127.0.0.1",
					LIGHTCLAW_HTTP_PORT: "0",
					LIGHTCLAW_HTTP_API_KEYS: "lc_cross_key:alice",
					LIGHTCLAW_RUN_DELTA_FLUSH_CHARS: "20",
					LIGHTCLAW_RUN_DELTA_FLUSH_MS: "25",
					LIGHTCLAW_RUN_POLL_MS: "25",
				}),
				workingDir: workDir,
				sandbox: { type: "host" },
				sessionRepository: sharedRepo,
				sessionLock: sharedLock,
				fauxProvider: faux,
				modelOverride: faux.getModel(),
				createRunner: (sb, id, dir, cfg, goals, overrides) =>
					createAgentRunner(sb, id, dir, cfg, goals, {
						...overrides,
						inMemoryState: true,
						quiet: true,
					}),
				createTransport: passiveHttpTransport,
			});
			cleanups.push(() => rt.shutdown());
			await rt.start();
			return rt;
		};

		const app1 = await startApp("app-1");
		const app2 = await startApp("app-2");

		const createRes = await app1.opsServer!.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: "Bearer lc_cross_key" },
			body: JSON.stringify({ title: "Cross Instance Runs" }),
		});
		const sessionId = (JSON.parse(createRes.body) as { data: { id: string } }).data.id;

		// app-1 受理并运行后台 run
		const runCreate = await app1.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/runs`,
			headers: { authorization: "Bearer lc_cross_key" },
			body: JSON.stringify({ content: "run across instances" }),
		});
		expect(runCreate.status).toBe(202);
		const runId = (JSON.parse(runCreate.body) as { data: { id: string } }).data.id;

		// 客户端直接连到 app-2（app-2 无本地 activeRuns，退化为数据库轮询：先收前几帧断开，再携带 Last-Event-ID 续传完成）
		const subAbort = new AbortController();
		const firstPart: Array<{ id: number; event: string; data: Record<string, unknown> }> = [];
		await app2.sessionService!.subscribeRunEvents({
			userId: "alice",
			runId,
			afterEventId: 0,
			signal: subAbort.signal,
			onFrame: (frame) => {
				firstPart.push({
					id: frame.id,
					event: frame.event,
					data: frame.data as unknown as Record<string, unknown>,
				});
				if (frame.event === "delta") {
					subAbort.abort();
				}
			},
		});
		expect(firstPart[0]?.event).toBe("start");
		const lastEventId = firstPart[firstPart.length - 1]!.id;

		// 等待 app-1 后台执行完毕或直接阻塞订阅：先轮询到终态再用 Last-Event-ID 从 app-2 HTTP 接口续传余下帧
		const restPart: Array<{ id: number; event: string; data: Record<string, unknown> }> = [];
		await app2.sessionService!.subscribeRunEvents({
			userId: "alice",
			runId,
			afterEventId: lastEventId,
			onFrame: (frame) => {
				restPart.push({
					id: frame.id,
					event: frame.event,
					data: frame.data as unknown as Record<string, unknown>,
				});
			},
		});
		const frames = [...firstPart, ...restPart];
		expect(frames[0].event).toBe("start");
		expect(frames[frames.length - 1].event).toBe("done");
		for (let i = 0; i < frames.length; i++) {
			expect(frames[i].id).toBe(i + 1);
		}
		const text = frames
			.filter((f) => f.event === "delta")
			.map((f) => String(f.data.text ?? ""))
			.join("");
		expect(text).toBe(replyText);

		// 终态后经 app-2 HTTP /runs/:id/events 仍支持任意 Last-Event-ID 回放
		const httpReplay = await app2.opsServer!.handleRequest({
			method: "GET",
			url: `/api/v1/runs/${runId}/events`,
			headers: { authorization: "Bearer lc_cross_key", "last-event-id": String(lastEventId) },
		});
		expect(httpReplay.status).toBe(200);
		expect(parseSseBody(httpReplay.body).map((f) => f.id)).toEqual(restPart.map((f) => f.id));

		// 验证同步 POST /messages 也复用同一 run 执行路径（落库 session_runs + session_run_events）
		const syncRes = await app1.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: "Bearer lc_cross_key" },
			body: JSON.stringify({ content: "sync single path" }),
		});
		expect(syncRes.status).toBe(200);
		const syncData = (JSON.parse(syncRes.body) as { data: { run_id?: string } }).data;
		expect(syncData.run_id).toBeTruthy();

		const syncRunQuery = await app2.opsServer!.handleRequest({
			method: "GET",
			url: `/api/v1/runs/${syncData.run_id}`,
			headers: { authorization: "Bearer lc_cross_key" },
		});
		expect(syncRunQuery.status).toBe(200);
		expect(JSON.parse(syncRunQuery.body).data.status).toBe("completed");
	});

	it("RunEventPersister 单次落库失败不阻断后续 delta/done 事件且不产生未捕获拒绝", async () => {
		const root = tempRoot();
		const controlDir = join(root, "control");
		const workDir = join(root, "work");
		const store = new SqliteControlStore(join(controlDir, "lightclaw-state.sqlite"));
		const repo = new SqliteSessionRepository(store);
		await repo.init();
		cleanups.push(() => store.close());

		let failedOnce = false;
		const originalAppendRunEvent = repo.appendRunEvent.bind(repo);
		repo.appendRunEvent = async (input) => {
			if (!failedOnce && input.eventType === "delta") {
				failedOnce = true;
				throw new Error("simulated transient db error");
			}
			return await originalAppendRunEvent(input);
		};

		const faux = registerFauxProvider({
			api: "faux-persister-resilient",
			provider: "faux-persister-resilient",
			tokenSize: { min: 4, max: 6 },
			tokensPerSecond: 1000,
		});
		cleanups.push(() => faux.unregister());
		const reply =
			"FIRST_CHUNK_0123456789_0123456789 " + "SECOND_CHUNK_0123456789_0123456789 " + "THIRD_CHUNK_0123456789_DONE";
		faux.setResponses([() => fauxAssistantMessage(reply, { stopReason: "stop" })]);

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		cleanups.push(() => {
			process.off("unhandledRejection", onUnhandled);
		});

		const rt = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "http",
				LIGHTCLAW_CONTROL_DIR: controlDir,
				LIGHTCLAW_DB_DRIVER: "sqlite",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_HTTP_HOST: "127.0.0.1",
				LIGHTCLAW_HTTP_PORT: "0",
				LIGHTCLAW_HTTP_API_KEYS: "lc_persist_key:alice",
				LIGHTCLAW_RUN_DELTA_FLUSH_CHARS: "24",
				LIGHTCLAW_RUN_DELTA_FLUSH_MS: "20",
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			sqliteStore: store,
			sessionRepository: repo,
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rt.shutdown());
		await rt.start();

		const sessionId = (
			JSON.parse(
				(
					await rt.opsServer!.handleRequest({
						method: "POST",
						url: "/api/v1/sessions",
						headers: { authorization: "Bearer lc_persist_key" },
						body: JSON.stringify({ title: "Persister Resilience" }),
					})
				).body,
			) as { data: { id: string } }
		).data.id;

		const runId = (
			JSON.parse(
				(
					await rt.opsServer!.handleRequest({
						method: "POST",
						url: `/api/v1/sessions/${sessionId}/runs`,
						headers: { authorization: "Bearer lc_persist_key" },
						body: JSON.stringify({ content: "test resilient persister" }),
					})
				).body,
			) as { data: { id: string } }
		).data.id;

		await expect
			.poll(
				async () =>
					(
						JSON.parse(
							(
								await rt.opsServer!.handleRequest({
									method: "GET",
									url: `/api/v1/runs/${runId}`,
									headers: { authorization: "Bearer lc_persist_key" },
								})
							).body,
						) as { data: { status: string } }
					).data.status,
				{ timeout: 5_000, interval: 20 },
			)
			.toBe("completed");

		expect(failedOnce).toBe(true);
		expect(unhandled).toEqual([]);

		const eventsRes = await rt.opsServer!.handleRequest({
			method: "GET",
			url: `/api/v1/runs/${runId}/events?last_event_id=0`,
			headers: { authorization: "Bearer lc_persist_key" },
		});
		const frames = parseSseBody(eventsRes.body);
		expect(frames[0]?.event).toBe("start");
		expect(frames.some((f) => f.event === "delta")).toBe(true);
		expect(frames[frames.length - 1]?.event).toBe("done");
	});
});
