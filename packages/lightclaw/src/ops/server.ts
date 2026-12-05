import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AuditRecord } from "../audit/query.js";
import type { McpServerSnapshot } from "../mcp/types.js";
import type { SqliteAuditQuery, SqliteAuditSummary } from "../storage/sqlite-store.js";

export interface OpsHttpRequest {
	method: string;
	url: string;
	headers: Record<string, string | string[] | undefined>;
}

export interface OpsHttpResponse {
	status: number;
	headers: Record<string, string>;
	body: string;
}

export interface OpsServerOptions {
	host?: string;
	port: number;
	authToken?: string;
	getHealth: () => { ok: boolean; detail: Record<string, unknown> };
	getReady: () => { ready: boolean; detail: Record<string, unknown> };
	getStatus: () => Record<string, unknown>;
	getMetrics: () => string;
	queryAudit?: (filter: SqliteAuditQuery) => { records: AuditRecord[]; total: number; summary?: SqliteAuditSummary };
	getMcpStatus?: () => readonly McpServerSnapshot[];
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

	async handleRequest(req: OpsHttpRequest): Promise<OpsHttpResponse> {
		if (req.method !== "GET") {
			return jsonResponse(405, { error: "method_not_allowed" });
		}
		const parsedUrl = new URL(req.url || "/", "http://localhost");
		const pathname = parsedUrl.pathname;

		if (pathname === "/healthz") {
			const health = this.options.getHealth();
			return jsonResponse(health.ok ? 200 : 503, health.detail);
		}
		if (pathname === "/readyz") {
			const ready = this.options.getReady();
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

	async start(): Promise<{ host: string; port: number }> {
		if (this.server) {
			return { host: this.host, port: this.boundPort ?? this.port };
		}
		const server = createServer((req: IncomingMessage, res: ServerResponse) => {
			void this.handleRequest({
				method: req.method ?? "GET",
				url: req.url ?? "/",
				headers: req.headers,
			})
				.then((result) => {
					res.writeHead(result.status, result.headers);
					res.end(result.body);
				})
				.catch((error) => {
					const message = error instanceof Error ? error.message : String(error);
					res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ error: "internal_error", message }));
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
