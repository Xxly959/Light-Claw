import {
	CreateRunBodySchema,
	CreateSessionBodySchema,
	createSuccessEnvelopeSchema,
	DeleteSessionDataSchema,
	ErrorEnvelopeSchema,
	MessageDtoSchema,
	MessageListDataSchema,
	RunDtoSchema,
	SendMessageBodySchema,
	SendMessageDataSchema,
	SessionDtoSchema,
	SessionListDataSchema,
} from "./schemas.js";

export interface OpenApiOptions {
	version?: string;
	title?: string;
}

export function buildOpenApiDocument(options: OpenApiOptions = {}): Record<string, unknown> {
	const version = options.version ?? "0.70.6";
	const title = options.title ?? "LightClaw HTTP Agent Service API";
	return {
		openapi: "3.1.0",
		info: {
			title,
			version,
			description:
				"LightClaw HTTP Session & SSE Agent API with MySQL 8 / SQLite persistence, multi-user isolation, and Prometheus observability.",
		},
		servers: [{ url: "/" }],
		components: {
			securitySchemes: {
				bearerAuth: {
					type: "http",
					scheme: "bearer",
					description: "API Key passed via Authorization: Bearer <key>",
				},
				apiKeyHeader: {
					type: "apiKey",
					in: "header",
					name: "X-API-Key",
					description: "API Key passed via X-API-Key header",
				},
			},
			schemas: {
				CreateSessionBody: CreateSessionBodySchema,
				SendMessageBody: SendMessageBodySchema,
				CreateRunBody: CreateRunBodySchema,
				Session: SessionDtoSchema,
				Message: MessageDtoSchema,
				Run: RunDtoSchema,
				SessionListData: SessionListDataSchema,
				MessageListData: MessageListDataSchema,
				SendMessageData: SendMessageDataSchema,
				DeleteSessionData: DeleteSessionDataSchema,
				ErrorEnvelope: ErrorEnvelopeSchema,
			},
		},
		paths: {
			"/healthz": {
				get: {
					summary: "Liveness probe",
					responses: {
						"200": { description: "Process is alive" },
						"503": { description: "Process is shutting down" },
					},
				},
			},
			"/readyz": {
				get: {
					summary: "Readiness probe (includes DB pool / SQLite health check)",
					responses: {
						"200": { description: "Service is ready" },
						"503": { description: "Dependency unavailable or stopping" },
					},
				},
			},
			"/metrics": {
				get: {
					summary: "Prometheus 0.0.4 metrics",
					security: [{ bearerAuth: [] }],
					responses: {
						"200": { description: "Prometheus exposition format text" },
						"401": { description: "Unauthorized" },
					},
				},
			},
			"/openapi.json": {
				get: {
					summary: "OpenAPI 3.1.0 specification JSON",
					responses: { "200": { description: "OpenAPI document" } },
				},
			},
			"/docs": {
				get: {
					summary: "Offline self-contained API explorer",
					responses: { "200": { description: "HTML documentation UI" } },
				},
			},
			"/api/v1/sessions": {
				post: {
					summary: "Create a new isolated agent session",
					security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
					requestBody: {
						required: false,
						content: {
							"application/json": {
								schema: { $ref: "#/components/schemas/CreateSessionBody" },
							},
						},
					},
					responses: {
						"201": {
							description: "Session created",
							content: {
								"application/json": {
									schema: createSuccessEnvelopeSchema(SessionDtoSchema),
								},
							},
						},
						"400": {
							description: "Invalid argument",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
						"401": {
							description: "Unauthorized",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
					},
				},
				get: {
					summary: "List authenticated user's sessions (keyset cursor pagination)",
					security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
					parameters: [
						{ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
						{ name: "cursor", in: "query", schema: { type: "string" } },
					],
					responses: {
						"200": {
							description: "Cursor-paginated session list",
							content: {
								"application/json": {
									schema: createSuccessEnvelopeSchema(SessionListDataSchema),
								},
							},
						},
						"400": {
							description: "Invalid cursor or limit",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
						"401": {
							description: "Unauthorized",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
					},
				},
			},
			"/api/v1/sessions/{session_id}": {
				get: {
					summary: "Get session metadata owned by the authenticated user",
					security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
					parameters: [{ name: "session_id", in: "path", required: true, schema: { type: "string" } }],
					responses: {
						"200": {
							description: "Session detail",
							content: {
								"application/json": {
									schema: createSuccessEnvelopeSchema(SessionDtoSchema),
								},
							},
						},
						"404": {
							description: "Session not found or not owned by caller",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
					},
				},
				delete: {
					summary: "Delete session, cascade messages, and clean channel workspace",
					security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
					parameters: [{ name: "session_id", in: "path", required: true, schema: { type: "string" } }],
					responses: {
						"200": {
							description: "Session deleted",
							content: {
								"application/json": {
									schema: createSuccessEnvelopeSchema(DeleteSessionDataSchema),
								},
							},
						},
						"404": {
							description: "Session not found or not owned by caller",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
					},
				},
			},
			"/api/v1/sessions/{session_id}/messages": {
				get: {
					summary: "List ordered message history (keyset cursor pagination on seq)",
					security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
					parameters: [
						{ name: "session_id", in: "path", required: true, schema: { type: "string" } },
						{ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200, default: 50 } },
						{ name: "cursor", in: "query", schema: { type: "string" } },
					],
					responses: {
						"200": {
							description: "Ordered message history",
							content: {
								"application/json": {
									schema: createSuccessEnvelopeSchema(MessageListDataSchema),
								},
							},
						},
						"404": {
							description: "Session not found or not owned by caller",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
					},
				},
				post: {
					summary: "Send user message and run agent (JSON or SSE text/event-stream, supports Idempotency-Key)",
					security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
					parameters: [
						{ name: "session_id", in: "path", required: true, schema: { type: "string" } },
						{
							name: "Idempotency-Key",
							in: "header",
							required: false,
							description:
								"Optional idempotency key (1-128 chars [A-Za-z0-9._:-]). Replays completed responses with X-Idempotency-Replayed: true in the requested format (JSON or SSE).",
							schema: { type: "string", minLength: 1, maxLength: 128 },
						},
					],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: { $ref: "#/components/schemas/SendMessageBody" },
							},
						},
					},
					responses: {
						"200": {
							description: "Synchronous JSON envelope or SSE stream (start, delta, tool, done, error)",
							content: {
								"application/json": {
									schema: createSuccessEnvelopeSchema(SendMessageDataSchema),
								},
								"text/event-stream": {
									schema: { type: "string" },
								},
							},
						},
						"400": {
							description: "Validation error or invalid Idempotency-Key",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
						"404": {
							description: "Session not found",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
						"409": {
							description: "Idempotency-Key is currently in_progress (active lease)",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
						"422": {
							description: "Idempotency-Key reused with a different request payload or session",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
						"429": {
							description: "User token-bucket rate limit exceeded (check Retry-After header)",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
					},
				},
			},
			"/api/v1/sessions/{session_id}/runs": {
				post: {
					summary: "Create an asynchronous background run for a session (returns 202 Accepted with run_id)",
					security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
					parameters: [
						{ name: "session_id", in: "path", required: true, schema: { type: "string" } },
						{
							name: "Idempotency-Key",
							in: "header",
							required: false,
							description:
								"Optional idempotency key (1-128 chars [A-Za-z0-9._:-]). Replays completed 202 run creation envelope.",
							schema: { type: "string", minLength: 1, maxLength: 128 },
						},
					],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: { $ref: "#/components/schemas/CreateRunBody" },
							},
						},
					},
					responses: {
						"202": {
							description: "Run accepted for asynchronous execution",
							content: {
								"application/json": {
									schema: createSuccessEnvelopeSchema(RunDtoSchema),
								},
							},
						},
						"400": {
							description: "Validation error or invalid Idempotency-Key",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
						"404": {
							description: "Session not found",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
						"409": {
							description: "Idempotency-Key is currently in_progress",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
						"422": {
							description: "Idempotency-Key reused with a different payload",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
						"429": {
							description: "User token-bucket rate limit exceeded (check Retry-After header)",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
					},
				},
			},
			"/api/v1/runs/{run_id}": {
				get: {
					summary: "Query run execution status, lease state, and linked message sequence numbers",
					security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
					parameters: [{ name: "run_id", in: "path", required: true, schema: { type: "string" } }],
					responses: {
						"200": {
							description: "Run detail",
							content: {
								"application/json": {
									schema: createSuccessEnvelopeSchema(RunDtoSchema),
								},
							},
						},
						"404": {
							description: "Run not found or not owned by caller",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
					},
				},
			},
			"/api/v1/runs/{run_id}/events": {
				get: {
					summary: "Subscribe to persisted and live SSE events for a run (supports Last-Event-ID resume)",
					security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
					parameters: [
						{ name: "run_id", in: "path", required: true, schema: { type: "string" } },
						{
							name: "Last-Event-ID",
							in: "header",
							required: false,
							description: "Resume from events with event_id strictly greater than this non-negative integer",
							schema: { type: "integer", minimum: 0 },
						},
						{
							name: "last_event_id",
							in: "query",
							required: false,
							description: "Query fallback for Last-Event-ID",
							schema: { type: "integer", minimum: 0 },
						},
					],
					responses: {
						"200": {
							description: "SSE stream with persistent id: <event_id> frames (start, delta, tool, done, error)",
							content: { "text/event-stream": { schema: { type: "string" } } },
						},
						"400": {
							description: "Invalid run_id or Last-Event-ID",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
						"404": {
							description: "Run not found or not owned by caller",
							content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
						},
					},
				},
			},
		},
	};
}

/**
 * 零外部 CDN 依赖的离线 OpenAPI 文档页：全部样式与交互脚本内联，断网环境仍可查看与调试。
 */
export function renderOfflineDocsHtml(title = "LightClaw HTTP API Docs"): string {
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  :root { color-scheme: light dark; --bg: #0f172a; --card: #1e293b; --text: #e2e8f0; --muted: #94a3b8; --accent: #38bdf8; --border: #334155; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
  header { padding: 20px 28px; border-bottom: 1px solid var(--border); display: flex; flex-wrap: wrap; gap: 16px; align-items: center; justify-content: space-between; }
  main { max-width: 1080px; margin: 24px auto; padding: 0 20px 48px; }
  .toolbar { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; margin-bottom: 20px; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
  input, textarea, select { background: #0b1220; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; font-family: ui-monospace, monospace; font-size: 13px; }
  button { background: var(--accent); color: #082f49; border: 0; border-radius: 6px; padding: 8px 14px; font-weight: 600; cursor: pointer; }
  .route { background: var(--card); border: 1px solid var(--border); border-radius: 8px; margin-bottom: 14px; padding: 14px 16px; }
  .method { display: inline-block; font-family: ui-monospace, monospace; font-weight: 700; font-size: 12px; padding: 2px 8px; border-radius: 4px; background: #0369a1; color: #f0f9ff; margin-right: 8px; text-transform: uppercase; }
  .path { font-family: ui-monospace, monospace; font-weight: 600; }
  pre { background: #0b1220; border: 1px solid var(--border); border-radius: 6px; padding: 12px; overflow: auto; font-size: 12px; max-height: 360px; }
  .muted { color: var(--muted); font-size: 13px; }
</style>
</head>
<body>
<header>
  <div>
    <strong>${title}</strong>
    <div class="muted" id="meta">Loading /openapi.json ...</div>
  </div>
  <a href="/openapi.json" style="color: var(--accent); font-family: ui-monospace, monospace;">/openapi.json</a>
</header>
<main>
  <section class="toolbar">
    <label>API Key: <input id="apiKey" type="password" placeholder="Bearer / X-API-Key" size="32" /></label>
    <span class="muted">Offline self-contained docs (zero external CDN assets).</span>
  </section>
  <section id="endpoints"></section>
</main>
<script>
(async function () {
  const metaEl = document.getElementById("meta");
  const container = document.getElementById("endpoints");
  const keyInput = document.getElementById("apiKey");
  try {
    const res = await fetch("/openapi.json");
    const spec = await res.json();
    metaEl.textContent = spec.info.title + " v" + spec.info.version + " (OpenAPI " + spec.openapi + ")";
    for (const [path, methods] of Object.entries(spec.paths || {})) {
      for (const [method, op] of Object.entries(methods || {})) {
        const card = document.createElement("div");
        card.className = "route";
        const header = document.createElement("div");
        header.innerHTML = '<span class="method"></span><span class="path"></span> <span class="muted"></span>';
        header.querySelector(".method").textContent = method;
        header.querySelector(".path").textContent = path;
        header.querySelector(".muted").textContent = op.summary || "";
        card.appendChild(header);

        const details = document.createElement("details");
        const summary = document.createElement("summary");
        summary.className = "muted";
        summary.textContent = "Schema & Try Out";
        details.appendChild(summary);

        const preSpec = document.createElement("pre");
        preSpec.textContent = JSON.stringify({ parameters: op.parameters, requestBody: op.requestBody, responses: op.responses }, null, 2);
        details.appendChild(preSpec);

        if (method === "get" && !path.includes("{")) {
          const btn = document.createElement("button");
          btn.textContent = "Send GET";
          const out = document.createElement("pre");
          out.style.display = "none";
          btn.addEventListener("click", async () => {
            const headers = {};
            if (keyInput.value.trim()) headers["Authorization"] = "Bearer " + keyInput.value.trim();
            const r = await fetch(path, { headers });
            out.style.display = "block";
            out.textContent = "HTTP " + r.status + "\\n\\n" + (await r.text());
          });
          details.appendChild(btn);
          details.appendChild(out);
        }
        card.appendChild(details);
        container.appendChild(card);
      }
    }
  } catch (err) {
    metaEl.textContent = "Failed to load /openapi.json: " + err;
  }
})();
</script>
</body>
</html>`;
}
