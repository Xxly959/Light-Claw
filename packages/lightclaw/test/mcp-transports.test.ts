import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpClient } from "../src/mcp/client.js";
import { StreamableHttpMcpTransport } from "../src/mcp/transport-http.js";
import { StdioMcpTransport } from "../src/mcp/transport-stdio.js";
import { McpRpcError, McpSessionExpiredError } from "../src/mcp/types.js";

const roots: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-mcp-tx-"));
	roots.push(root);
	return root;
}

afterEach(async () => {
	while (cleanups.length > 0) {
		const fn = cleanups.pop()!;
		await fn();
	}
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function writeMockStdioServer(root: string): string {
	const scriptPath = join(root, "mock-stdio-mcp.mjs");
	const source = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const pendingTimers = new Map();
let sawUnsupportedReply = false;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === "srv-req-1" && msg.error) {
    sawUnsupportedReply = msg.error.code === -32601;
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-stdio", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "notifications/initialized") {
    // Emit a server-initiated unsupported request to verify client replies -32601 without hanging.
    send({ jsonrpc: "2.0", id: "srv-req-1", method: "sampling/createMessage", params: {} });
    return;
  }
  if (msg.method === "notifications/cancelled") {
    const timer = pendingTimers.get(msg.params?.requestId);
    if (timer) {
      clearTimeout(timer);
      pendingTimers.delete(msg.params?.requestId);
    }
    return;
  }
  if (msg.method === "tools/list") {
    const cursor = msg.params?.cursor;
    if (!cursor) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "env_probe",
              description: "Inspect subprocess env",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
            },
          ],
          nextCursor: "page-2",
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "slow_op",
              description: "Wait before replying",
              inputSchema: {
                type: "object",
                properties: { delayMs: { type: "number" } },
                required: ["delayMs"],
              },
            },
            {
              name: "rich_op",
              description: "Return text/image/structuredContent",
              inputSchema: { type: "object", properties: { fail: { type: "boolean" } } },
            },
          ],
        },
      });
    }
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    if (name === "env_probe") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                explicit: process.env.MCP_EXPLICIT ?? null,
                leakedApiKey: process.env.OPENAI_API_KEY ?? null,
                leakedLightclaw: process.env.LIGHTCLAW_FEISHU_APP_SECRET ?? null,
                sawUnsupportedReply,
              }),
            },
          ],
        },
      });
      return;
    }
    if (name === "slow_op") {
      const timer = setTimeout(() => {
        pendingTimers.delete(msg.id);
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "finished" }] },
        });
      }, Number(args.delayMs ?? 500));
      pendingTimers.set(msg.id, timer);
      return;
    }
    if (name === "rich_op") {
      if (args.fail) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "boom" }], isError: true },
        });
        return;
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [
            { type: "text", text: "hello" },
            { type: "image", data: "AQID", mimeType: "image/png" },
          ],
          structuredContent: { ok: true },
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32602, message: "Unknown tool" },
    });
  }
});
`;
	writeFileSync(scriptPath, source, "utf8");
	return scriptPath;
}

describe("MCP stdio 传输", () => {
	it("完成握手、分页列举工具、环境变量隔离与客户端不支持请求拒绝", async () => {
		const root = tempRoot();
		const script = writeMockStdioServer(root);
		const prevApiKey = process.env.OPENAI_API_KEY;
		const prevSecret = process.env.LIGHTCLAW_FEISHU_APP_SECRET;
		process.env.OPENAI_API_KEY = "sk-host-should-not-leak";
		process.env.LIGHTCLAW_FEISHU_APP_SECRET = "feishu-secret-should-not-leak";
		cleanups.push(() => {
			if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = prevApiKey;
			if (prevSecret === undefined) delete process.env.LIGHTCLAW_FEISHU_APP_SECRET;
			else process.env.LIGHTCLAW_FEISHU_APP_SECRET = prevSecret;
		});

		const transport = new StdioMcpTransport({
			command: process.execPath,
			args: [script],
			env: { MCP_EXPLICIT: "yes-123" },
			defaultTimeoutMs: 5_000,
		});
		const client = new McpClient(transport);
		cleanups.push(() => client.close());

		const init = await client.connect();
		expect(init.protocolVersion).toBe("2025-03-26");

		const tools = await client.listTools();
		expect(tools.map((t) => t.name)).toEqual(["env_probe", "slow_op", "rich_op"]);

		const envResult = await client.callTool("env_probe", {});
		const envPayload = JSON.parse((envResult.content[0] as { type: "text"; text: string }).text);
		expect(envPayload).toEqual({
			explicit: "yes-123",
			leakedApiKey: null,
			leakedLightclaw: null,
			sawUnsupportedReply: true,
		});

		const rich = await client.callTool("rich_op", {});
		expect(rich.content).toHaveLength(2);
		expect(rich.structuredContent).toEqual({ ok: true });

		const errResult = await client.callTool("rich_op", { fail: true });
		expect(errResult.isError).toBe(true);

		await expect(client.callTool("missing_tool", {})).rejects.toBeInstanceOf(McpRpcError);
	});

	it("支持 AbortSignal 取消与超时控制", async () => {
		const root = tempRoot();
		const script = writeMockStdioServer(root);
		const transport = new StdioMcpTransport({
			command: process.execPath,
			args: [script],
			env: {},
			defaultTimeoutMs: 5_000,
		});
		const client = new McpClient(transport);
		cleanups.push(() => client.close());
		await client.connect();

		const controller = new AbortController();
		setTimeout(() => controller.abort(), 30);
		await expect(client.callTool("slow_op", { delayMs: 2_000 }, { signal: controller.signal })).rejects.toThrow(
			"取消",
		);

		await expect(client.callTool("slow_op", { delayMs: 2_000 }, { timeoutMs: 40 })).rejects.toThrow("超时");
	});
});

describe("MCP Streamable HTTP 传输", () => {
	it("支持 JSON 与 SSE 双响应、Mcp-Session-Id 传递、404 失效重连、DELETE 清理与禁止重定向", async () => {
		let activeSession = "sess-1";
		const deletedSessions: string[] = [];
		let lastAuthHeader: string | undefined;

		const fakeFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/redirect")) {
				if (init?.redirect === "error") throw new TypeError("redirect mode is error");
				return new Response(null, { status: 302, headers: { Location: "/mcp" } });
			}
			const headers = new Headers(init?.headers);
			lastAuthHeader = headers.get("authorization") ?? undefined;
			if (init?.method === "DELETE") {
				const sessionHeader = headers.get("mcp-session-id");
				if (sessionHeader) deletedSessions.push(sessionHeader);
				return new Response(null, { status: 200 });
			}

			const msg = JSON.parse(String(init?.body ?? "{}")) as {
				id?: number;
				method: string;
				params?: Record<string, unknown>;
			};

			if (msg.method === "initialize") {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json", "Mcp-Session-Id": activeSession },
					},
				);
			}

			if (headers.get("mcp-session-id") !== activeSession) {
				return new Response("session not found", { status: 404, headers: { "Content-Type": "text/plain" } });
			}

			if (msg.method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}

			if (msg.method === "tools/list") {
				const sseBody =
					": keepalive\n\n" +
					`data: ${JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							tools: [
								{
									name: "sse_echo",
									description: "Echo over SSE",
									inputSchema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
								},
							],
						},
					})}\n\n`;
				return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
			}

			if (msg.method === "tools/call") {
				const argMsg = String((msg.params?.arguments as { msg?: string } | undefined)?.msg ?? "");
				const sseBody = `event: message\ndata: ${JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: { content: [{ type: "text", text: `sse:${argMsg}` }] },
				})}\n\n`;
				return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
			}

			return new Response("bad method", { status: 400 });
		};

		const transport = new StreamableHttpMcpTransport({
			url: "https://mcp.local/mcp",
			headers: { Authorization: "Bearer secret-token" },
			defaultTimeoutMs: 5_000,
			fetchFn: fakeFetch,
		});
		const client = new McpClient(transport);
		cleanups.push(() => client.close());

		await client.connect();
		expect(lastAuthHeader).toBe("Bearer secret-token");
		expect(transport.currentSessionId).toBe("sess-1");

		const tools = await client.listTools();
		expect(tools.map((t) => t.name)).toEqual(["sse_echo"]);

		const ok = await client.callTool("sse_echo", { msg: "hi" });
		expect((ok.content[0] as { type: "text"; text: string }).text).toBe("sse:hi");

		// Rotate session on server -> next call must raise McpSessionExpiredError so manager can reconnect cleanly.
		activeSession = "sess-2";
		await expect(client.callTool("sse_echo", { msg: "expired" })).rejects.toBeInstanceOf(McpSessionExpiredError);
		expect(transport.currentSessionId).toBeUndefined();

		await client.connect();
		expect(transport.currentSessionId).toBe("sess-2");
		await client.close();
		expect(deletedSessions).toEqual(["sess-2"]);

		const redirectTransport = new StreamableHttpMcpTransport({
			url: "https://mcp.local/redirect",
			headers: {},
			defaultTimeoutMs: 5_000,
			fetchFn: fakeFetch,
		});
		const redirectClient = new McpClient(redirectTransport);
		await expect(redirectClient.connect()).rejects.toThrow();
	});

	it("在独立子进程中通过真实 node:http 与原生 fetch 完成 Streamable HTTP 端到端往返", () => {
		const script = `
import { createServer } from "node:http";
import { once } from "node:events";
import { McpClient } from "./src/mcp/client.ts";
import { StreamableHttpMcpTransport } from "./src/mcp/transport-http.ts";

let deleted = false;
const server = createServer(async (req, res) => {
  if (req.method === "DELETE") {
    deleted = req.headers["mcp-session-id"] === "live-s1";
    res.writeHead(200);
    res.end();
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (msg.method === "initialize") {
    res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "live-s1" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } }));
    return;
  }
  if (msg.method === "notifications/initialized") {
    res.writeHead(202);
    res.end();
    return;
  }
  if (msg.method === "tools/list") {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] } }) + "\\n\\n");
    return;
  }
  if (msg.method === "tools/call") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "wire-ok" }] } }));
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
const client = new McpClient(new StreamableHttpMcpTransport({ url: "http://127.0.0.1:" + port + "/mcp", headers: {} }));
try {
  await client.connect();
  const tools = await client.listTools();
  const res = await client.callTool("ping", {});
  await client.close();
  console.log(JSON.stringify({ tools: tools.map((t) => t.name), text: res.content[0].text, deleted }));
} finally {
  server.close();
  await once(server, "close");
}
`;
		const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
			encoding: "utf8",
			timeout: 10_000,
			env: { ...process.env, NODE_OPTIONS: "", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
		});
		expect(JSON.parse(output.trim())).toEqual({ tools: ["ping"], text: "wire-ok", deleted: true });
	});
});
