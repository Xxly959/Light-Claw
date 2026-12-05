import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AuditRecord } from "../audit/query.js";
import type { AuthenticatedHttpActor, HttpApiKeyAuthenticator } from "../http/auth.js";
import {
	type ApiEnvelope,
	computeIdempotencyRequestHash,
	DEFAULT_MAX_JSON_BODY_BYTES,
	envelopeError,
	envelopeSuccess,
	extractIdempotencyKey,
	extractLastEventId,
	HttpApiError,
	parseJsonBody,
	resolveRequestId,
	toErrorResponse,
} from "../http/protocol.js";
import type { HttpUserRateLimiter } from "../http/rate-limit.js";
import {
	CreateRunBodySchema,
	CreateSessionBodySchema,
	parseCursorLimitParam,
	SendMessageBodySchema,
	validateRunIdParam,
	validateSchema,
	validateSessionIdParam,
} from "../http/schemas.js";
import type {
	HttpSessionService,
	RunStreamFrame,
	SendSessionMessageResult,
	SessionStreamEvent,
} from "../http/session-service.js";
import type { McpServerSnapshot } from "../mcp/types.js";
import { SessionLockTimeoutError, SessionLockUnavailableError } from "../redis/session-lock.js";
import { InvalidCursorError, StaleFencingTokenError } from "../storage/session-repository.js";
import type { SqliteAuditQuery, SqliteAuditSummary } from "../storage/sqlite-store.js";
import type { MetricsRegistry } from "./metrics.js";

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
	rateLimiter?: HttpUserRateLimiter;
}

export interface OpsServerOptions {
	host?: string;
	port: number;
	authToken?: string;
	instanceId?: string;
	metrics?: MetricsRegistry;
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

function resolveWantsStream(
	headers: Record<string, string | string[] | undefined>,
	rawBody: string | undefined,
): boolean {
	let wantsStream = acceptsEventStream(headers);
	if (rawBody?.trim()) {
		try {
			const parsed: unknown = JSON.parse(rawBody);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const streamField = (parsed as Record<string, unknown>).stream;
				if (typeof streamField === "boolean") {
					wantsStream = streamField;
				}
			}
		} catch {
			// Invalid JSON is validated separately so it returns a structured 400 JSON error.
		}
	}
	return wantsStream;
}

function formatSseFrame(frame: SessionStreamEvent | RunStreamFrame): string {
	const idLine = frame.id !== undefined ? `id: ${frame.id}\n` : "";
	return `${idLine}event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`;
}

function buildSseReplayFrames(responseJson: string, fallbackRequestId: string): SessionStreamEvent[] {
	const envelope = JSON.parse(responseJson) as ApiEnvelope<SendSessionMessageResult>;
	const data = envelope.data;
	if (!data) {
		throw new HttpApiError(500, "INTERNAL_ERROR", "幂等重放记录缺少响应体数据");
	}
	const frames: SessionStreamEvent[] = [
		{
			event: "start",
			data: {
				request_id: envelope.request_id || fallbackRequestId,
				session_id: data.session_id,
				user_message: data.user_message,
			},
		},
	];
	if (data.assistant_message.content.length > 0) {
		frames.push({
			event: "delta",
			data: { text: data.assistant_message.content },
		});
	}
	frames.push({
		event: "done",
		data,
	});
	return frames;
}

interface PostMessagesExecution {
	idempotencyOutcome?: "miss" | "replay" | "conflict" | "mismatch";
	streamed: boolean;
	response?: OpsHttpResponse;
}

function normalizeSessionApiError(error: unknown): unknown {
	if (error instanceof InvalidCursorError) {
		return new HttpApiError(400, "INVALID_ARGUMENT", error.message);
	}
	if (error instanceof SessionLockTimeoutError) {
		return new HttpApiError(409, "CONFLICT", error.message, { reason: "session_lock_timeout" });
	}
	if (error instanceof StaleFencingTokenError) {
		return new HttpApiError(409, "CONFLICT", error.message, { reason: "stale_fencing_token" });
	}
	if (error instanceof SessionLockUnavailableError) {
		return new HttpApiError(503, "UPSTREAM_UNAVAILABLE", error.message, { reason: "session_lock_unavailable" });
	}
	return error;
}

function hasEmittedStreamError(error: unknown): boolean {
	if (!(error instanceof HttpApiError) || !error.details || typeof error.details !== "object") {
		return false;
	}
	return "assistant_message" in error.details || "streamed_error_emitted" in error.details;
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

type SessionApiRoute =
	| { kind: "collection" }
	| { kind: "item"; sessionId: string }
	| { kind: "messages"; sessionId: string }
	| { kind: "session_runs"; sessionId: string }
	| { kind: "run_item"; runId: string }
	| { kind: "run_events"; runId: string };

function matchSessionRoute(pathname: string): SessionApiRoute | null {
	if (pathname === "/api/v1/sessions") return { kind: "collection" };
	if (pathname.startsWith("/api/v1/sessions/")) {
		const rest = pathname.slice("/api/v1/sessions/".length);
		if (rest.endsWith("/messages")) {
			const rawId = rest.slice(0, -"/messages".length);
			if (!rawId || rawId.includes("/")) return null;
			return { kind: "messages", sessionId: decodeURIComponent(rawId) };
		}
		if (rest.endsWith("/runs")) {
			const rawId = rest.slice(0, -"/runs".length);
			if (!rawId || rawId.includes("/")) return null;
			return { kind: "session_runs", sessionId: decodeURIComponent(rawId) };
		}
		if (!rest || rest.includes("/")) return null;
		return { kind: "item", sessionId: decodeURIComponent(rest) };
	}
	if (pathname.startsWith("/api/v1/runs/")) {
		const rest = pathname.slice("/api/v1/runs/".length);
		if (rest.endsWith("/events")) {
			const rawId = rest.slice(0, -"/events".length);
			if (!rawId || rawId.includes("/")) return null;
			return { kind: "run_events", runId: decodeURIComponent(rawId) };
		}
		if (!rest || rest.includes("/")) return null;
		return { kind: "run_item", runId: decodeURIComponent(rest) };
	}
	return null;
}

/** 归一化路由模板，防止 Prometheus route 标签因 session_id / run_id 基数爆炸。 */
export function normalizeHttpRoute(pathname: string): string {
	switch (pathname) {
		case "/healthz":
		case "/readyz":
		case "/metrics":
		case "/openapi.json":
		case "/docs":
		case "/api/v1/status":
		case "/api/v1/audit":
		case "/api/v1/mcp":
		case "/api/v1/sessions":
			return pathname;
		default: {
			const route = matchSessionRoute(pathname);
			if (!route) return "/unknown";
			switch (route.kind) {
				case "collection":
					return "/api/v1/sessions";
				case "item":
					return "/api/v1/sessions/:id";
				case "messages":
					return "/api/v1/sessions/:id/messages";
				case "session_runs":
					return "/api/v1/sessions/:id/runs";
				case "run_item":
					return "/api/v1/runs/:id";
				case "run_events":
					return "/api/v1/runs/:id/events";
			}
		}
	}
}

export class OpsHttpServer {
	private readonly host: string;
	private readonly port: number;
	private readonly authToken: string | undefined;
	private server: Server | undefined;
	private boundPort: number | undefined;
	private activeSseConnections = 0;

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

	private async authenticateAndRateLimitSessionActor(
		headers: Record<string, string | string[] | undefined>,
	): Promise<{ actor: AuthenticatedHttpActor; rateLimitHeaders?: Record<string, string> }> {
		const actor = this.authenticateSessionActor(headers);
		const mount = this.options.sessionApi;
		if (!mount?.rateLimiter) {
			return { actor };
		}
		let decision: Awaited<ReturnType<HttpUserRateLimiter["consume"]>>;
		try {
			decision = await mount.rateLimiter.consume(actor.userId);
		} catch (error) {
			this.options.metrics?.incCounter("lightclaw_rate_limit_hits_total", { result: "error" });
			throw error;
		}
		this.options.metrics?.incCounter("lightclaw_rate_limit_hits_total", {
			result: decision.allowed ? "allowed" : "rejected",
		});
		const rlHeaders: Record<string, string> = {
			"X-RateLimit-Limit": String(decision.limit),
			"X-RateLimit-Remaining": String(Math.max(0, decision.remaining)),
		};
		if (!decision.allowed) {
			const retryAfter = String(decision.retryAfterSeconds ?? 1);
			throw new HttpApiError(
				429,
				"RATE_LIMITED",
				"请求过于频繁，请稍后再试",
				{ retry_after_seconds: decision.retryAfterSeconds ?? 1, limit: decision.limit },
				{ ...rlHeaders, "Retry-After": retryAfter },
			);
		}
		return { actor, rateLimitHeaders: rlHeaders };
	}

	private observeHttpMetric(method: string, pathname: string, status: number, startedAtMs: number): void {
		const metrics = this.options.metrics;
		if (!metrics) return;
		const labels = {
			method: method.toUpperCase(),
			route: normalizeHttpRoute(pathname),
			status: String(status),
		};
		metrics.incCounter("lightclaw_http_requests_total", labels);
		metrics.observeHistogram(
			"lightclaw_http_request_duration_seconds",
			Math.max(0, (performance.now() - startedAtMs) / 1000),
			labels,
		);
	}

	private recordIdempotencyMetric(outcome: PostMessagesExecution["idempotencyOutcome"] | undefined): void {
		if (!outcome || !this.options.metrics) return;
		this.options.metrics.incCounter("lightclaw_idempotency_hits_total", { outcome });
	}

	private applyHeaders(response: OpsHttpResponse, extraHeaders?: Record<string, string>): OpsHttpResponse {
		if (!extraHeaders || Object.keys(extraHeaders).length === 0) return response;
		return {
			...response,
			headers: { ...response.headers, ...extraHeaders },
		};
	}

	private async executePostMessages(options: {
		headers: Record<string, string | string[] | undefined>;
		rawBody: string | undefined;
		sessionId: string;
		requestId: string;
		signal?: AbortSignal;
		streamWriter?: {
			begin: (extraHeaders?: Record<string, string>) => void;
			writeFrame: (frame: SessionStreamEvent) => void;
		};
	}): Promise<PostMessagesExecution> {
		const mount = this.options.sessionApi;
		if (!mount) {
			return {
				streamed: false,
				response: envelopeError(404, "SESSION_NOT_FOUND", options.requestId, "Session API 未启用"),
			};
		}

		try {
			const { actor, rateLimitHeaders } = await this.authenticateAndRateLimitSessionActor(options.headers);
			const sessionId = validateSessionIdParam(options.sessionId);
			const maxBytes = mount.maxBodyBytes ?? DEFAULT_MAX_JSON_BODY_BYTES;
			const rawText = options.rawBody ?? "";
			if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
				throw new HttpApiError(413, "PAYLOAD_TOO_LARGE", `请求体超过 ${maxBytes} 字节限制`);
			}
			const idempotencyKey = extractIdempotencyKey(options.headers);
			// 先校验会话归属再写入幂等表，防止未授权/不存在会话写入幂等键或返回 200 stream。
			await mount.service.getSession(actor.userId, sessionId);

			const wantsStream = resolveWantsStream(options.headers, options.rawBody);
			let validatedBody: { content: string; stream?: boolean } | undefined;
			let leaseOwner: string | undefined;
			let idempotencySettled = false;
			let idempotencyOutcome: PostMessagesExecution["idempotencyOutcome"];
			let renewTimer: NodeJS.Timeout | undefined;

			if (idempotencyKey) {
				const requestHash = computeIdempotencyRequestHash(sessionId, options.rawBody);
				leaseOwner = randomUUID();
				const leaseTtlMs = mount.service.idempotencyLeaseMs;
				const recordTtlMs = mount.service.idempotencyTtlMs;
				const idem = await mount.service.beginIdempotency({
					userId: actor.userId,
					idempotencyKey,
					sessionId,
					requestHash,
					leaseOwner,
					leaseTtlMs,
					recordTtlMs,
				});

				if (idem.outcome === "mismatch") {
					this.recordIdempotencyMetric("mismatch");
					return {
						idempotencyOutcome: "mismatch",
						streamed: false,
						response: this.applyHeaders(
							envelopeError(
								422,
								"UNPROCESSABLE_ENTITY",
								options.requestId,
								"Idempotency-Key 已绑定不同请求内容",
							),
							rateLimitHeaders,
						),
					};
				}

				if (idem.outcome === "in_progress") {
					this.recordIdempotencyMetric("conflict");
					return {
						idempotencyOutcome: "conflict",
						streamed: false,
						response: this.applyHeaders(
							envelopeError(409, "CONFLICT", options.requestId, "相同 Idempotency-Key 的请求正在执行中", {
								lease_expires_at: idem.leaseExpiresAt,
							}),
							rateLimitHeaders,
						),
					};
				}

				if (idem.outcome === "replay") {
					this.recordIdempotencyMetric("replay");
					if (idem.httpStatus === 200 && wantsStream) {
						const frames = buildSseReplayFrames(idem.responseJson, options.requestId);
						if (options.streamWriter) {
							options.streamWriter.begin({ ...rateLimitHeaders, "X-Idempotency-Replayed": "true" });
							for (const frame of frames) {
								options.streamWriter.writeFrame(frame);
							}
							return { idempotencyOutcome: "replay", streamed: true };
						}
						return {
							idempotencyOutcome: "replay",
							streamed: true,
							response: {
								status: 200,
								headers: {
									"Content-Type": "text/event-stream; charset=utf-8",
									"Cache-Control": "no-cache, no-transform",
									"X-Request-Id": options.requestId,
									"X-Idempotency-Replayed": "true",
									...rateLimitHeaders,
								},
								body: frames.map(formatSseFrame).join(""),
							},
						};
					}
					return {
						idempotencyOutcome: "replay",
						streamed: false,
						response: {
							status: idem.httpStatus,
							headers: {
								"Content-Type": "application/json; charset=utf-8",
								"Cache-Control": "no-store",
								"X-Request-Id": options.requestId,
								"X-Idempotency-Replayed": "true",
								...rateLimitHeaders,
							},
							body: idem.responseJson,
						},
					};
				}

				idempotencyOutcome = "miss";
				this.recordIdempotencyMetric("miss");
				try {
					const parsed = parseJsonBody(options.rawBody, maxBytes);
					validatedBody = validateSchema(SendMessageBodySchema, parsed);
				} catch (error) {
					if (error instanceof HttpApiError && error.status >= 400 && error.status < 500) {
						const errRes = this.applyHeaders(toErrorResponse(error, options.requestId), rateLimitHeaders);
						await mount.service.completeIdempotency({
							userId: actor.userId,
							idempotencyKey,
							leaseOwner,
							httpStatus: errRes.status,
							responseJson: errRes.body,
							expiresAt: new Date(Date.now() + recordTtlMs),
						});
						idempotencySettled = true;
						return { idempotencyOutcome, streamed: false, response: errRes };
					}
					await mount.service
						.releaseIdempotency({ userId: actor.userId, idempotencyKey, leaseOwner })
						.catch(() => {});
					idempotencySettled = true;
					throw error;
				}

				const renewIntervalMs = Math.max(250, Math.floor(leaseTtlMs / 3));
				renewTimer = setInterval(() => {
					if (idempotencySettled || !leaseOwner) return;
					void mount.service
						.renewIdempotencyLease({
							userId: actor.userId,
							idempotencyKey,
							leaseOwner,
							leaseExpiresAt: new Date(Date.now() + leaseTtlMs),
						})
						.catch(() => {});
				}, renewIntervalMs);
				renewTimer.unref();
			} else {
				const parsed = parseJsonBody(options.rawBody, maxBytes);
				validatedBody = validateSchema(SendMessageBodySchema, parsed);
			}

			let streamStarted = false;
			const bufferedFrames: SessionStreamEvent[] = [];
			if (wantsStream && options.streamWriter) {
				options.streamWriter.begin(rateLimitHeaders);
				streamStarted = true;
			}

			try {
				const result = await mount.service.sendMessage({
					userId: actor.userId,
					sessionId,
					content: validatedBody.content,
					requestId: options.requestId,
					signal: options.signal,
					onEvent: wantsStream
						? (frame) => {
								if (options.streamWriter) {
									options.streamWriter.writeFrame(frame);
								} else {
									bufferedFrames.push(frame);
								}
							}
						: undefined,
					onBeforeDone: async (donePayload) => {
						if (idempotencyKey && leaseOwner) {
							const canonical = envelopeSuccess(200, options.requestId, donePayload);
							await mount.service.completeIdempotency({
								userId: actor.userId,
								idempotencyKey,
								leaseOwner,
								httpStatus: 200,
								responseJson: canonical.body,
								expiresAt: new Date(Date.now() + mount.service.idempotencyTtlMs),
							});
							idempotencySettled = true;
						}
					},
				});

				if (wantsStream && options.streamWriter) {
					return { idempotencyOutcome, streamed: true };
				}
				if (wantsStream) {
					return {
						idempotencyOutcome,
						streamed: true,
						response: {
							status: 200,
							headers: {
								"Content-Type": "text/event-stream; charset=utf-8",
								"Cache-Control": "no-cache, no-transform",
								"X-Request-Id": options.requestId,
								...rateLimitHeaders,
							},
							body: bufferedFrames.map(formatSseFrame).join(""),
						},
					};
				}
				return {
					idempotencyOutcome,
					streamed: false,
					response: this.applyHeaders(envelopeSuccess(200, options.requestId, result), rateLimitHeaders),
				};
			} catch (error) {
				const normalized = normalizeSessionApiError(error);
				if (idempotencyKey && leaseOwner && !idempotencySettled) {
					const shouldRelease =
						Boolean(options.signal?.aborted) ||
						!(normalized instanceof HttpApiError) ||
						normalized.status === 404 ||
						normalized.status === 409 ||
						normalized.status >= 500;
					if (shouldRelease) {
						await mount.service
							.releaseIdempotency({ userId: actor.userId, idempotencyKey, leaseOwner })
							.catch(() => {});
					} else if (normalized.status >= 400 && normalized.status < 500) {
						const errRes = toErrorResponse(normalized, options.requestId);
						await mount.service
							.completeIdempotency({
								userId: actor.userId,
								idempotencyKey,
								leaseOwner,
								httpStatus: errRes.status,
								responseJson: errRes.body,
								expiresAt: new Date(Date.now() + mount.service.idempotencyTtlMs),
							})
							.catch(() => {});
					}
					idempotencySettled = true;
				}
				if (streamStarted && options.streamWriter) {
					if (!hasEmittedStreamError(normalized)) {
						options.streamWriter.writeFrame({
							event: "error",
							data: {
								code: normalized instanceof HttpApiError ? normalized.code : "INTERNAL_ERROR",
								message: normalized instanceof Error ? normalized.message : String(normalized),
								stop_reason:
									normalized instanceof HttpApiError && normalized.status === 409 ? "aborted" : "error",
							},
						});
					}
					return { idempotencyOutcome, streamed: true };
				}
				throw normalized;
			} finally {
				if (renewTimer) clearInterval(renewTimer);
			}
		} catch (error) {
			return { streamed: false, response: toErrorResponse(normalizeSessionApiError(error), options.requestId) };
		}
	}

	private async executePostRuns(options: {
		headers: Record<string, string | string[] | undefined>;
		rawBody: string | undefined;
		sessionId: string;
		requestId: string;
	}): Promise<OpsHttpResponse> {
		const mount = this.options.sessionApi;
		if (!mount) {
			return envelopeError(404, "SESSION_NOT_FOUND", options.requestId, "Session API 未启用");
		}
		try {
			const { actor, rateLimitHeaders } = await this.authenticateAndRateLimitSessionActor(options.headers);
			const sessionId = validateSessionIdParam(options.sessionId);
			const maxBytes = mount.maxBodyBytes ?? DEFAULT_MAX_JSON_BODY_BYTES;
			const rawText = options.rawBody ?? "";
			if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
				throw new HttpApiError(413, "PAYLOAD_TOO_LARGE", `请求体超过 ${maxBytes} 字节限制`);
			}
			const idempotencyKey = extractIdempotencyKey(options.headers);
			await mount.service.getSession(actor.userId, sessionId);

			let validatedBody: { content: string } | undefined;
			let leaseOwner: string | undefined;
			let idempotencySettled = false;

			if (idempotencyKey) {
				const requestHash = computeIdempotencyRequestHash(sessionId, options.rawBody, "runs");
				leaseOwner = randomUUID();
				const leaseTtlMs = mount.service.idempotencyLeaseMs;
				const recordTtlMs = mount.service.idempotencyTtlMs;
				const idem = await mount.service.beginIdempotency({
					userId: actor.userId,
					idempotencyKey,
					sessionId,
					requestHash,
					leaseOwner,
					leaseTtlMs,
					recordTtlMs,
				});
				if (idem.outcome === "mismatch") {
					this.recordIdempotencyMetric("mismatch");
					return this.applyHeaders(
						envelopeError(422, "UNPROCESSABLE_ENTITY", options.requestId, "Idempotency-Key 已绑定不同请求内容"),
						rateLimitHeaders,
					);
				}
				if (idem.outcome === "in_progress") {
					this.recordIdempotencyMetric("conflict");
					return this.applyHeaders(
						envelopeError(409, "CONFLICT", options.requestId, "相同 Idempotency-Key 的请求正在执行中", {
							lease_expires_at: idem.leaseExpiresAt,
						}),
						rateLimitHeaders,
					);
				}
				if (idem.outcome === "replay") {
					this.recordIdempotencyMetric("replay");
					return {
						status: idem.httpStatus,
						headers: {
							"Content-Type": "application/json; charset=utf-8",
							"Cache-Control": "no-store",
							"X-Request-Id": options.requestId,
							"X-Idempotency-Replayed": "true",
							...rateLimitHeaders,
						},
						body: idem.responseJson,
					};
				}

				this.recordIdempotencyMetric("miss");
				try {
					const parsed = parseJsonBody(options.rawBody, maxBytes);
					validatedBody = validateSchema(CreateRunBodySchema, parsed);
				} catch (error) {
					if (error instanceof HttpApiError && error.status >= 400 && error.status < 500) {
						const errRes = this.applyHeaders(toErrorResponse(error, options.requestId), rateLimitHeaders);
						await mount.service.completeIdempotency({
							userId: actor.userId,
							idempotencyKey,
							leaseOwner,
							httpStatus: errRes.status,
							responseJson: errRes.body,
							expiresAt: new Date(Date.now() + recordTtlMs),
						});
						idempotencySettled = true;
						return errRes;
					}
					await mount.service
						.releaseIdempotency({ userId: actor.userId, idempotencyKey, leaseOwner })
						.catch(() => {});
					idempotencySettled = true;
					throw error;
				}
			} else {
				const parsed = parseJsonBody(options.rawBody, maxBytes);
				validatedBody = validateSchema(CreateRunBodySchema, parsed);
			}

			try {
				const runDto = await mount.service.createRun({
					userId: actor.userId,
					sessionId,
					content: validatedBody.content,
					requestId: options.requestId,
				});
				const okRes = envelopeSuccess(202, options.requestId, runDto, "run accepted");
				if (idempotencyKey && leaseOwner && !idempotencySettled) {
					await mount.service.completeIdempotency({
						userId: actor.userId,
						idempotencyKey,
						leaseOwner,
						httpStatus: 202,
						responseJson: okRes.body,
						expiresAt: new Date(Date.now() + mount.service.idempotencyTtlMs),
					});
					idempotencySettled = true;
				}
				return this.applyHeaders(okRes, rateLimitHeaders);
			} catch (error) {
				if (idempotencyKey && leaseOwner && !idempotencySettled) {
					await mount.service
						.releaseIdempotency({ userId: actor.userId, idempotencyKey, leaseOwner })
						.catch(() => {});
				}
				throw error;
			}
		} catch (error) {
			return toErrorResponse(normalizeSessionApiError(error), options.requestId);
		}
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
			const method = req.method.toUpperCase();
			if (route.kind === "messages" && method === "POST") {
				const exec = await this.executePostMessages({
					headers: req.headers,
					rawBody: req.body,
					sessionId: route.sessionId,
					requestId,
				});
				return exec.response ?? envelopeError(500, "INTERNAL_ERROR", requestId, "未生成 HTTP 响应");
			}
			if (route.kind === "session_runs" && method === "POST") {
				return await this.executePostRuns({
					headers: req.headers,
					rawBody: req.body,
					sessionId: route.sessionId,
					requestId,
				});
			}

			const { actor, rateLimitHeaders } = await this.authenticateAndRateLimitSessionActor(req.headers);
			const maxBytes = mount.maxBodyBytes ?? DEFAULT_MAX_JSON_BODY_BYTES;

			if (route.kind === "run_item") {
				const runId = validateRunIdParam(route.runId);
				if (method === "GET") {
					const run = await mount.service.getRun(actor.userId, runId);
					return this.applyHeaders(envelopeSuccess(200, requestId, run), rateLimitHeaders);
				}
				return this.applyHeaders(
					envelopeError(405, "METHOD_NOT_ALLOWED", requestId, `不支持的方法：${method}`),
					rateLimitHeaders,
				);
			}

			if (route.kind === "run_events") {
				const runId = validateRunIdParam(route.runId);
				if (method !== "GET") {
					return this.applyHeaders(
						envelopeError(405, "METHOD_NOT_ALLOWED", requestId, `不支持的方法：${method}`),
						rateLimitHeaders,
					);
				}
				const afterEventId = extractLastEventId(req.headers, parsedUrl.searchParams.get("last_event_id"));
				const frames: RunStreamFrame[] = [];
				await mount.service.subscribeRunEvents({
					userId: actor.userId,
					runId,
					afterEventId,
					onFrame: (frame) => {
						frames.push(frame);
					},
				});
				return {
					status: 200,
					headers: {
						"Content-Type": "text/event-stream; charset=utf-8",
						"Cache-Control": "no-cache, no-transform",
						"X-Request-Id": requestId,
						...rateLimitHeaders,
					},
					body: frames.map(formatSseFrame).join(""),
				};
			}

			if (route.kind === "collection") {
				if (method === "POST") {
					const rawBody = parseJsonBody(req.body, maxBytes);
					const body = validateSchema(CreateSessionBodySchema, rawBody);
					const session = await mount.service.createSession(actor.userId, body);
					return this.applyHeaders(envelopeSuccess(201, requestId, session, "session created"), rateLimitHeaders);
				}
				if (method === "GET") {
					const limit = parseCursorLimitParam(parsedUrl.searchParams.get("limit"), 20, 100);
					const cursor = parsedUrl.searchParams.get("cursor")?.trim() || undefined;
					const list = await mount.service.listSessions(actor.userId, { limit, cursor });
					return this.applyHeaders(envelopeSuccess(200, requestId, list), rateLimitHeaders);
				}
				return this.applyHeaders(
					envelopeError(405, "METHOD_NOT_ALLOWED", requestId, `不支持的方法：${method}`),
					rateLimitHeaders,
				);
			}

			const sessionId = validateSessionIdParam(route.sessionId);

			if (route.kind === "item") {
				if (method === "GET") {
					const session = await mount.service.getSession(actor.userId, sessionId);
					return this.applyHeaders(envelopeSuccess(200, requestId, session), rateLimitHeaders);
				}
				if (method === "DELETE") {
					const deleted = await mount.service.deleteSession(actor.userId, sessionId);
					if (!deleted) {
						throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话不存在或无权访问");
					}
					return this.applyHeaders(
						envelopeSuccess(200, requestId, { deleted: true, session_id: sessionId }, "session deleted"),
						rateLimitHeaders,
					);
				}
				return this.applyHeaders(
					envelopeError(405, "METHOD_NOT_ALLOWED", requestId, `不支持的方法：${method}`),
					rateLimitHeaders,
				);
			}

			if (route.kind === "messages") {
				if (method === "GET") {
					const limit = parseCursorLimitParam(parsedUrl.searchParams.get("limit"), 50, 200);
					const cursor = parsedUrl.searchParams.get("cursor")?.trim() || undefined;
					const result = await mount.service.listMessages(actor.userId, sessionId, { limit, cursor });
					return this.applyHeaders(envelopeSuccess(200, requestId, result), rateLimitHeaders);
				}
				return this.applyHeaders(
					envelopeError(405, "METHOD_NOT_ALLOWED", requestId, `不支持的方法：${method}`),
					rateLimitHeaders,
				);
			}

			return envelopeError(404, "SESSION_NOT_FOUND", requestId, "接口路径不存在");
		} catch (error) {
			return toErrorResponse(normalizeSessionApiError(error), requestId);
		}
	}

	private async dispatchRequest(req: OpsHttpRequest, parsedUrl: URL): Promise<OpsHttpResponse> {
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
			if (
				pathname === "/api/v1/sessions" ||
				pathname.startsWith("/api/v1/sessions/") ||
				pathname.startsWith("/api/v1/runs/")
			) {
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

	private withInstanceHeaders(headers: Record<string, string>): Record<string, string> {
		if (!this.options.instanceId) return headers;
		return { ...headers, "X-LightClaw-Instance": this.options.instanceId };
	}

	async handleRequest(req: OpsHttpRequest): Promise<OpsHttpResponse> {
		const startedAt = performance.now();
		const parsedUrl = new URL(req.url || "/", "http://localhost");
		const response = await this.dispatchRequest(req, parsedUrl);
		this.observeHttpMetric(req.method, parsedUrl.pathname, response.status, startedAt);
		return this.options.instanceId
			? this.applyHeaders(response, { "X-LightClaw-Instance": this.options.instanceId })
			: response;
	}

	private async handleNodeHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const startedAt = performance.now();
		const method = (req.method ?? "GET").toUpperCase();
		const url = req.url ?? "/";
		const parsedUrl = new URL(url, "http://localhost");
		const requestId = resolveRequestId(req.headers);
		const mount = this.options.sessionApi;
		const maxBodyBytes = mount?.maxBodyBytes ?? DEFAULT_MAX_JSON_BODY_BYTES;

		let rawBody: string | undefined;
		if (method === "POST" || method === "PUT" || method === "PATCH") {
			try {
				rawBody = await readIncomingBody(req, maxBodyBytes);
			} catch (error) {
				const errRes = toErrorResponse(error, requestId);
				res.writeHead(errRes.status, this.withInstanceHeaders(errRes.headers));
				res.end(errRes.body);
				this.observeHttpMetric(method, parsedUrl.pathname, errRes.status, startedAt);
				return;
			}
		}

		if (mount && method === "POST") {
			const route = matchSessionRoute(parsedUrl.pathname);
			if (route?.kind === "messages") {
				const abortController = new AbortController();
				const onClose = () => {
					if (!res.writableEnded) abortController.abort();
				};
				req.on("aborted", onClose);
				res.on("close", onClose);
				let streamBegun = false;
				let statusCode = 200;
				try {
					const exec = await this.executePostMessages({
						headers: req.headers,
						rawBody,
						sessionId: route.sessionId,
						requestId,
						signal: abortController.signal,
						streamWriter: {
							begin: (extraHeaders = {}) => {
								streamBegun = true;
								this.activeSseConnections += 1;
								this.options.metrics?.setGauge("lightclaw_sse_active_connections", this.activeSseConnections);
								res.writeHead(
									200,
									this.withInstanceHeaders({
										"Content-Type": "text/event-stream; charset=utf-8",
										"Cache-Control": "no-cache, no-transform",
										Connection: "keep-alive",
										"X-Accel-Buffering": "no",
										"X-Request-Id": requestId,
										...extraHeaders,
									}),
								);
								res.flushHeaders?.();
							},
							writeFrame: (frame) => {
								if (!res.writableEnded && !res.destroyed) {
									res.write(formatSseFrame(frame));
								}
							},
						},
					});
					if (!streamBegun && exec.response) {
						statusCode = exec.response.status;
						res.writeHead(exec.response.status, this.withInstanceHeaders(exec.response.headers));
						res.end(exec.response.body);
					} else if (!res.writableEnded) {
						res.end();
					}
				} finally {
					req.off("aborted", onClose);
					res.off("close", onClose);
					if (streamBegun) {
						this.activeSseConnections = Math.max(0, this.activeSseConnections - 1);
						this.options.metrics?.setGauge("lightclaw_sse_active_connections", this.activeSseConnections);
					}
					this.observeHttpMetric(method, parsedUrl.pathname, statusCode, startedAt);
				}
				return;
			}
		}

		if (mount && method === "GET") {
			const route = matchSessionRoute(parsedUrl.pathname);
			if (route?.kind === "run_events") {
				let statusCode = 200;
				let streamBegun = false;
				const abortController = new AbortController();
				const onClose = () => {
					if (!res.writableEnded) abortController.abort();
				};
				try {
					const { actor, rateLimitHeaders } = await this.authenticateAndRateLimitSessionActor(req.headers);
					const runId = validateRunIdParam(route.runId);
					const afterEventId = extractLastEventId(req.headers, parsedUrl.searchParams.get("last_event_id"));
					await mount.service.getRun(actor.userId, runId);

					req.on("aborted", onClose);
					res.on("close", onClose);
					streamBegun = true;
					this.activeSseConnections += 1;
					this.options.metrics?.setGauge("lightclaw_sse_active_connections", this.activeSseConnections);
					res.writeHead(
						200,
						this.withInstanceHeaders({
							"Content-Type": "text/event-stream; charset=utf-8",
							"Cache-Control": "no-cache, no-transform",
							Connection: "keep-alive",
							"X-Accel-Buffering": "no",
							"X-Request-Id": requestId,
							...rateLimitHeaders,
						}),
					);
					res.flushHeaders?.();
					await mount.service.subscribeRunEvents({
						userId: actor.userId,
						runId,
						afterEventId,
						signal: abortController.signal,
						onFrame: (frame) => {
							if (!res.writableEnded && !res.destroyed) {
								res.write(formatSseFrame(frame));
							}
						},
					});
					if (!res.writableEnded) {
						res.end();
					}
				} catch (error) {
					const normalized = normalizeSessionApiError(error);
					if (!streamBegun) {
						const errRes = toErrorResponse(normalized, requestId);
						statusCode = errRes.status;
						res.writeHead(errRes.status, this.withInstanceHeaders(errRes.headers));
						res.end(errRes.body);
					} else if (!res.writableEnded && !res.destroyed) {
						res.write(
							formatSseFrame({
								event: "error",
								data: {
									code: normalized instanceof HttpApiError ? normalized.code : "INTERNAL_ERROR",
									message: normalized instanceof Error ? normalized.message : String(normalized),
									stop_reason: "error",
								},
							}),
						);
						res.end();
					}
				} finally {
					req.off("aborted", onClose);
					res.off("close", onClose);
					if (streamBegun) {
						this.activeSseConnections = Math.max(0, this.activeSseConnections - 1);
						this.options.metrics?.setGauge("lightclaw_sse_active_connections", this.activeSseConnections);
					}
					this.observeHttpMetric(method, parsedUrl.pathname, statusCode, startedAt);
				}
				return;
			}
		}

		const result = await this.dispatchRequest(
			{
				method,
				url,
				headers: req.headers,
				body: rawBody,
			},
			parsedUrl,
		);
		res.writeHead(result.status, this.withInstanceHeaders(result.headers));
		res.end(result.body);
		this.observeHttpMetric(method, parsedUrl.pathname, result.status, startedAt);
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
