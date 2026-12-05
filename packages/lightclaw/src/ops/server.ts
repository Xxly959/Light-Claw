import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AuditRecord } from "../audit/query.js";
import type { AuthenticatedHttpActor, HttpApiKeyAuthenticator } from "../http/auth.js";
import {
	DEFAULT_MAX_JSON_BODY_BYTES,
	envelopeError,
	envelopeSuccess,
	HttpApiError,
	parseJsonBody,
	resolveRequestId,
	toErrorResponse,
} from "../http/protocol.js";
import {
	CreateSessionBodySchema,
	parseCursorLimitParam,
	SendMessageBodySchema,
	validateSchema,
	validateSessionIdParam,
} from "../http/schemas.js";
import type { HttpSessionService } from "../http/session-service.js";
import type { McpServerSnapshot } from "../mcp/types.js";
import { InvalidCursorError } from "../storage/session-repository.js";
import type { SqliteAuditQuery, SqliteAuditSummary } from "../storage/sqlite-store.js";

export interface OpsHttpRequest {
	method: string;
	url: string;
	headers: Record<string, string | string[] | undefined>;
	body?: string;
}

export interface OpsHttpResponse {
	status: number;
	headers: Record<string, string>;
	body: string;
}

export interface HttpSessionApiMount {
	auth: HttpApiKeyAuthenticator;
	service: HttpSessionService;
	openApiDoc: Record<string, unknown>;
	docsHtml: string;
	maxBodyBytes?: number;
}

export interface OpsServerOptions {
	host?: string;
	port: number;
	authToken?: string;
	getHealth: () => { ok: boolean; detail: Record<string, unknown> };
	getReady: () =>
		| { ready: boolean; detail: Record<string, unknown> }
		| Promise<{ ready: boolean; detail: Record<string, unknown> }>;
	getStatus: () => Record<string, unknown>;
	getMetrics: () => string;
	queryAudit?: (filter: SqliteAuditQuery) => { records: AuditRecord[]; total: number; summary?: SqliteAuditSummary };
	getMcpStatus?: () => readonly McpServerSnapshot[];
	sessionApi?: HttpSessionApiMount;
}

function isLoopbackHost(host: string): boolean {
	const normalized = host.trim().toLowerCase();
	return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

function constantTimeTokenEqual(presented: string, expected: string): boolean {
	const a = Buffer.from(presented, "utf8");
	const b = Buffer.from(expected, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

function jsonResponse(status: number, payload: unknown): OpsHttpResponse {
	return {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
		body: `${JSON.stringify(payload)}\n`,
	};
}

function parsePositiveInt(raw: string | null, fallback: number, max: number): number {
	if (raw === null || !raw.trim()) return fallback;
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
	return Math.min(parsed, max);
}

function parseNonNegativeInt(raw: string | null, fallback: number): number {
	if (raw === null || !raw.trim()) return fallback;
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 0) return fallback;
	return parsed;
}

function acceptsEventStream(headers: Record<string, string | string[] | undefined>): boolean {
	const raw = headers.accept;
	const accept = Array.isArray(raw) ? raw.join(",") : (raw ?? "");
	return accept.toLowerCase().includes("text/event-stream");
}

async function readIncomingBody(req: IncomingMessage, maxBytes: number): Promise<string> {
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
		totalBytes += buf.length;
		if (totalBytes > maxBytes) {
			throw new HttpApiError(413, "PAYLOAD_TOO_LARGE", `请求体超过 ${maxBytes} 字节限制`);
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function matchSessionRoute(
	pathname: string,
): { kind: "collection" } | { kind: "item"; sessionId: string } | { kind: "messages"; sessionId: string } | null {
	if (pathname === "/api/v1/sessions") return { kind: "collection" };
	if (!pathname.startsWith("/api/v1/sessions/")) return null;
	const rest = pathname.slice("/api/v1/sessions/".length);
	if (rest.endsWith("/messages")) {
		const rawId = rest.slice(0, -"/messages".length);
		if (!rawId || rawId.includes("/")) return null;
		return { kind: "messages", sessionId: decodeURIComponent(rawId) };
	}
	if (!rest || rest.includes("/")) return null;
	return { kind: "item", sessionId: decodeURIComponent(rest) };
}

export class OpsHttpServer {
	private readonly host: string;
	private readonly port: number;
	private readonly authToken: string | undefined;
	private server: Server | undefined;
	private boundPort: number | undefined;

	constructor(private readonly options: OpsServerOptions) {
		this.host = options.host?.trim() || "127.0.0.1";
		this.port = options.port;
		this.authToken = options.authToken?.trim() || undefined;
		if (!isLoopbackHost(this.host) && !this.authToken) {
			throw new Error(`Ops HTTP server 监听非回环地址 ${this.host} 时必须配置 LIGHTCLAW_OPS_AUTH_TOKEN`);
		}
	}

	get address(): { host: string; port: number } | undefined {
		if (!this.server || this.boundPort === undefined) return undefined;
		return { host: this.host, port: this.boundPort };
	}

	private isAuthorized(headers: Record<string, string | string[] | undefined>): boolean {
		if (!this.authToken) return true;
		const rawAuth = headers.authorization;
		const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
		if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
		const token = authHeader.slice("Bearer ".length).trim();
		if (!token) return false;
		return constantTimeTokenEqual(token, this.authToken);
	}

	private authenticateSessionActor(headers: Record<string, string | string[] | undefined>): AuthenticatedHttpActor {
		const mount = this.options.sessionApi;
		if (!mount) {
			throw new HttpApiError(404, "SESSION_NOT_FOUND", "Session API 未启用");
		}
		if (mount.auth.size === 0) {
			if (isLoopbackHost(this.host)) {
				return { userId: "local-dev", keyFingerprint: "loopback-dev" };
			}
			throw new HttpApiError(401, "UNAUTHORIZED", "未配置 HTTP API Key");
		}
		const actor = mount.auth.authenticate(headers);
		if (!actor) {
			throw new HttpApiError(401, "UNAUTHORIZED", "缺少或无效的 API Key");
		}
		return actor;
	}

	private async handleSessionRequest(
		req: OpsHttpRequest,
		pathname: string,
		parsedUrl: URL,
		requestId: string,
	): Promise<OpsHttpResponse> {
		const mount = this.options.sessionApi;
		if (!mount) {
			return envelopeError(404, "SESSION_NOT_FOUND", requestId, "Session API 未启用");
		}

		const route = matchSessionRoute(pathname);
		if (!route) {
			return envelopeError(404, "SESSION_NOT_FOUND", requestId, "接口路径不存在");
		}

		try {
			const actor = this.authenticateSessionActor(req.headers);
			const method = req.method.toUpperCase();
			const maxBytes = mount.maxBodyBytes ?? DEFAULT_MAX_JSON_BODY_BYTES;

			if (route.kind === "collection") {
				if (method === "POST") {
					const rawBody = parseJsonBody(req.body, maxBytes);
					const body = validateSchema(CreateSessionBodySchema, rawBody);
					const session = await mount.service.createSession(actor.userId, body);
					return envelopeSuccess(201, requestId, session, "session created");
				}
				if (method === "GET") {
					const limit = parseCursorLimitParam(parsedUrl.searchParams.get("limit"), 20, 100);
					const cursor = parsedUrl.searchParams.get("cursor")?.trim() || undefined;
					const list = await mount.service.listSessions(actor.userId, { limit, cursor });
					return envelopeSuccess(200, requestId, list);
				}
				return envelopeError(405, "METHOD_NOT_ALLOWED", requestId, `不支持的方法：${method}`);
			}

			const sessionId = validateSessionIdParam(route.sessionId);

			if (route.kind === "item") {
				if (method === "GET") {
					const session = await mount.service.getSession(actor.userId, sessionId);
					return envelopeSuccess(200, requestId, session);
				}
				if (method === "DELETE") {
					const deleted = await mount.service.deleteSession(actor.userId, sessionId);
					if (!deleted) {
						throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话不存在或无权访问");
					}
					return envelopeSuccess(200, requestId, { deleted: true, session_id: sessionId }, "session deleted");
				}
				return envelopeError(405, "METHOD_NOT_ALLOWED", requestId, `不支持的方法：${method}`);
			}

			if (route.kind === "messages") {
				if (method === "GET") {
					const limit = parseCursorLimitParam(parsedUrl.searchParams.get("limit"), 50, 200);
					const cursor = parsedUrl.searchParams.get("cursor")?.trim() || undefined;
					const result = await mount.service.listMessages(actor.userId, sessionId, { limit, cursor });
					return envelopeSuccess(200, requestId, result);
				}
				if (method === "POST") {
					const rawBody = parseJsonBody(req.body, maxBytes);
					const body = validateSchema(SendMessageBodySchema, rawBody);
					const result = await mount.service.sendMessage({
						userId: actor.userId,
						sessionId,
						content: body.content,
						requestId,
					});
					return envelopeSuccess(200, requestId, result);
				}
				return envelopeError(405, "METHOD_NOT_ALLOWED", requestId, `不支持的方法：${method}`);
			}

			return envelopeError(404, "SESSION_NOT_FOUND", requestId, "接口路径不存在");
		} catch (error) {
			if (error instanceof InvalidCursorError) {
				return envelopeError(400, "INVALID_ARGUMENT", requestId, error.message);
			}
			return toErrorResponse(error, requestId);
		}
	}

	async handleRequest(req: OpsHttpRequest): Promise<OpsHttpResponse> {
		const parsedUrl = new URL(req.url || "/", "http://localhost");
		const pathname = parsedUrl.pathname;
		const requestId = resolveRequestId(req.headers);

		if (this.options.sessionApi) {
			if (pathname === "/openapi.json") {
				if (req.method !== "GET") {
					return envelopeError(405, "METHOD_NOT_ALLOWED", requestId, "method_not_allowed");
				}
				return {
					status: 200,
					headers: {
						"Content-Type": "application/json; charset=utf-8",
						"Cache-Control": "no-store",
						"X-Request-Id": requestId,
					},
					body: `${JSON.stringify(this.options.sessionApi.openApiDoc, null, 2)}\n`,
				};
			}
			if (pathname === "/docs") {
				if (req.method !== "GET") {
					return envelopeError(405, "METHOD_NOT_ALLOWED", requestId, "method_not_allowed");
				}
				return {
					status: 200,
					headers: {
						"Content-Type": "text/html; charset=utf-8",
						"Cache-Control": "no-store",
						"X-Request-Id": requestId,
					},
					body: this.options.sessionApi.docsHtml,
				};
			}
			if (pathname === "/api/v1/sessions" || pathname.startsWith("/api/v1/sessions/")) {
				return await this.handleSessionRequest(req, pathname, parsedUrl, requestId);
			}
		}

		if (req.method !== "GET") {
			return jsonResponse(405, { error: "method_not_allowed" });
		}

		if (pathname === "/healthz") {
			const health = this.options.getHealth();
			return jsonResponse(health.ok ? 200 : 503, health.detail);
		}
		if (pathname === "/readyz") {
			const ready = await this.options.getReady();
			return jsonResponse(ready.ready ? 200 : 503, ready.detail);
		}

		if (pathname === "/metrics" || pathname.startsWith("/api/v1/")) {
			if (!this.isAuthorized(req.headers)) {
				return jsonResponse(401, { error: "unauthorized" });
			}
		}

		if (pathname === "/metrics") {
			return {
				status: 200,
				headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" },
				body: this.options.getMetrics(),
			};
		}

		if (pathname === "/api/v1/status") {
			return jsonResponse(200, this.options.getStatus());
		}

		if (pathname === "/api/v1/mcp") {
			return jsonResponse(200, { servers: this.options.getMcpStatus ? this.options.getMcpStatus() : [] });
		}

		if (pathname === "/api/v1/audit") {
			if (!this.options.queryAudit) {
				return jsonResponse(503, { error: "audit_store_unavailable" });
			}
			const params = parsedUrl.searchParams;
			const filter: SqliteAuditQuery = {
				tool: params.get("tool")?.trim() || undefined,
				channel: params.get("channel")?.trim() || undefined,
				outcome: params.get("outcome")?.trim() || undefined,
				decision: params.get("decision")?.trim() || undefined,
				since: params.get("since")?.trim() || undefined,
				until: params.get("until")?.trim() || undefined,
				limit: parsePositiveInt(params.get("limit"), 50, 500),
				offset: parseNonNegativeInt(params.get("offset"), 0),
			};
			return jsonResponse(200, this.options.queryAudit(filter));
		}

		return jsonResponse(404, { error: "not_found" });
	}

	private async handleNodeHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const method = (req.method ?? "GET").toUpperCase();
		const url = req.url ?? "/";
		const requestId = resolveRequestId(req.headers);
		const mount = this.options.sessionApi;
		const maxBodyBytes = mount?.maxBodyBytes ?? DEFAULT_MAX_JSON_BODY_BYTES;

		let rawBody: string | undefined;
		if (method === "POST" || method === "PUT" || method === "PATCH") {
			try {
				rawBody = await readIncomingBody(req, maxBodyBytes);
			} catch (error) {
				const errRes = toErrorResponse(error, requestId);
				res.writeHead(errRes.status, errRes.headers);
				res.end(errRes.body);
				return;
			}
		}

		if (mount && method === "POST") {
			const parsedUrl = new URL(url, "http://localhost");
			const route = matchSessionRoute(parsedUrl.pathname);
			if (route?.kind === "messages") {
				let wantsStream = acceptsEventStream(req.headers);
				let validatedBody: { content: string; stream?: boolean };
				let actor: AuthenticatedHttpActor;
				let sessionId: string;
				try {
					actor = this.authenticateSessionActor(req.headers);
					sessionId = validateSessionIdParam(route.sessionId);
					const parsed = parseJsonBody(rawBody, maxBodyBytes);
					validatedBody = validateSchema(SendMessageBodySchema, parsed);
					if (validatedBody.stream === true) wantsStream = true;
					else if (validatedBody.stream === false) wantsStream = false;
					if (wantsStream) {
						// 先校验会话归属再切换 SSE 响应头，避免越权/不存在会话返回 200 stream。
						await mount.service.getSession(actor.userId, sessionId);
					}
				} catch (error) {
					const errRes = toErrorResponse(error, requestId);
					res.writeHead(errRes.status, errRes.headers);
					res.end(errRes.body);
					return;
				}

				if (wantsStream) {
					const abortController = new AbortController();
					const onClose = () => {
						if (!res.writableEnded) abortController.abort();
					};
					req.on("close", onClose);
					res.writeHead(200, {
						"Content-Type": "text/event-stream; charset=utf-8",
						"Cache-Control": "no-cache, no-transform",
						Connection: "keep-alive",
						"X-Accel-Buffering": "no",
						"X-Request-Id": requestId,
					});
					res.flushHeaders?.();
					try {
						await mount.service.sendMessage({
							userId: actor.userId,
							sessionId,
							content: validatedBody.content,
							requestId,
							signal: abortController.signal,
							onEvent: (frame) => {
								if (!res.writableEnded && !res.destroyed) {
									res.write(`event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`);
								}
							},
						});
					} catch (error) {
						// sendMessage 在出错/中断前通常已发送 event:error；若在此前抛错则兜底推一帧 error。
						if (!(error instanceof HttpApiError && error.code === "CONFLICT")) {
							if (!res.writableEnded && !res.destroyed && !(error instanceof HttpApiError && error.details)) {
								const errPayload = {
									code: error instanceof HttpApiError ? error.code : "INTERNAL_ERROR",
									message: error instanceof Error ? error.message : String(error),
									stop_reason: "error",
								};
								res.write(`event: error\ndata: ${JSON.stringify(errPayload)}\n\n`);
							}
						}
					} finally {
						req.off("close", onClose);
						if (!res.writableEnded) res.end();
					}
					return;
				}
			}
		}

		const result = await this.handleRequest({
			method,
			url,
			headers: req.headers,
			body: rawBody,
		});
		res.writeHead(result.status, result.headers);
		res.end(result.body);
	}

	async start(): Promise<{ host: string; port: number }> {
		if (this.server) {
			return { host: this.host, port: this.boundPort ?? this.port };
		}
		const server = createServer((req: IncomingMessage, res: ServerResponse) => {
			void this.handleNodeHttp(req, res).catch((error) => {
				const message = error instanceof Error ? error.message : String(error);
				if (!res.headersSent) {
					res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
				}
				if (!res.writableEnded) {
					res.end(JSON.stringify({ error: "internal_error", message }));
				}
			});
		});

		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => {
				server.off("listening", onListening);
				reject(error);
			};
			const onListening = () => {
				server.off("error", onError);
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(this.port, this.host);
		});

		this.server = server;
		const address = server.address();
		this.boundPort = typeof address === "object" && address ? address.port : this.port;
		return { host: this.host, port: this.boundPort };
	}

	async stop(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		this.boundPort = undefined;
		if (!server) return;
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
	}
}
