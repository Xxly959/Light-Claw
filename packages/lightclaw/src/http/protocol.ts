import { createHash, randomUUID } from "node:crypto";

export type HttpErrorCode =
	| "OK"
	| "INVALID_ARGUMENT"
	| "UNAUTHORIZED"
	| "FORBIDDEN"
	| "SESSION_NOT_FOUND"
	| "RUN_NOT_FOUND"
	| "METHOD_NOT_ALLOWED"
	| "CONFLICT"
	| "PAYLOAD_TOO_LARGE"
	| "UNPROCESSABLE_ENTITY"
	| "RATE_LIMITED"
	| "INTERNAL_ERROR"
	| "UPSTREAM_UNAVAILABLE";

export interface ApiEnvelope<T = unknown> {
	code: HttpErrorCode;
	message: string;
	request_id: string;
	data?: T;
	details?: unknown;
}

export interface HttpJsonResult {
	status: number;
	headers: Record<string, string>;
	body: string;
}

export class HttpApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: HttpErrorCode,
		message: string,
		readonly details?: unknown,
		readonly headers?: Record<string, string>,
	) {
		super(message);
		this.name = "HttpApiError";
	}
}

export const DEFAULT_MAX_JSON_BODY_BYTES = 256 * 1024;

export function resolveRequestId(headers: Record<string, string | string[] | undefined>): string {
	const raw = headers["x-request-id"];
	const value = Array.isArray(raw) ? raw[0] : raw;
	const trimmed = value?.trim();
	if (trimmed && /^[A-Za-z0-9._-]{1,128}$/.test(trimmed)) {
		return trimmed;
	}
	return randomUUID();
}

export function envelopeSuccess<T>(status: number, requestId: string, data: T, message = "ok"): HttpJsonResult {
	const payload: ApiEnvelope<T> = {
		code: "OK",
		message,
		request_id: requestId,
		data,
	};
	return {
		status,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
			"X-Request-Id": requestId,
		},
		body: `${JSON.stringify(payload)}\n`,
	};
}

export function envelopeError(
	status: number,
	code: HttpErrorCode,
	requestId: string,
	message: string,
	details?: unknown,
): HttpJsonResult {
	const payload: ApiEnvelope<never> = {
		code,
		message,
		request_id: requestId,
		...(details !== undefined ? { details } : {}),
	};
	return {
		status,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
			"X-Request-Id": requestId,
		},
		body: `${JSON.stringify(payload)}\n`,
	};
}

export function toErrorResponse(error: unknown, requestId: string): HttpJsonResult {
	if (error instanceof HttpApiError) {
		const base = envelopeError(error.status, error.code, requestId, error.message, error.details);
		if (error.headers) {
			return { ...base, headers: { ...base.headers, ...error.headers } };
		}
		return base;
	}
	const message = error instanceof Error ? error.message : String(error);
	return envelopeError(500, "INTERNAL_ERROR", requestId, message || "Internal server error");
}

export function parseJsonBody(raw: string | undefined, maxBytes = DEFAULT_MAX_JSON_BODY_BYTES): unknown {
	const text = raw ?? "";
	if (Buffer.byteLength(text, "utf8") > maxBytes) {
		throw new HttpApiError(413, "PAYLOAD_TOO_LARGE", `请求体超过 ${maxBytes} 字节限制`);
	}
	if (!text.trim()) {
		return {};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new HttpApiError(400, "INVALID_ARGUMENT", "请求体不是合法 JSON");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new HttpApiError(400, "INVALID_ARGUMENT", "请求体必须是 JSON 对象");
	}
	return parsed;
}

const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

export function extractIdempotencyKey(headers: Record<string, string | string[] | undefined>): string | undefined {
	const raw = headers["idempotency-key"];
	if (raw === undefined) return undefined;
	const value = Array.isArray(raw) ? raw[0] : raw;
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	if (!trimmed || !IDEMPOTENCY_KEY_REGEX.test(trimmed)) {
		throw new HttpApiError(400, "INVALID_ARGUMENT", "Idempotency-Key 格式非法（需 1-128 位字母、数字或 . _ : -）");
	}
	return trimmed;
}

function canonicalizeJsonValue(value: unknown, omitKeys?: ReadonlySet<string>): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => canonicalizeJsonValue(item));
	}
	if (value && typeof value === "object") {
		const sorted: Record<string, unknown> = {};
		const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
		for (const [key, entryValue] of entries) {
			if (omitKeys?.has(key) || entryValue === undefined) continue;
			sorted[key] = canonicalizeJsonValue(entryValue);
		}
		return sorted;
	}
	return value;
}

/** 解析 SSE 续传游标：优先读取 Last-Event-ID 请求头，其次读取 query 参数 last_event_id；默认为 0。 */
export function extractLastEventId(
	headers: Record<string, string | string[] | undefined>,
	queryParam: string | null = null,
): number {
	const rawHeader = headers["last-event-id"];
	const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
	const candidate = headerVal?.trim() || queryParam?.trim() || "";
	if (!candidate) return 0;
	if (!/^\d{1,15}$/.test(candidate)) {
		throw new HttpApiError(400, "INVALID_ARGUMENT", "Last-Event-ID 必须是非负整数");
	}
	const parsed = Number(candidate);
	if (!Number.isSafeInteger(parsed) || parsed < 0) {
		throw new HttpApiError(400, "INVALID_ARGUMENT", "Last-Event-ID 必须是非负整数");
	}
	return parsed;
}

/** 计算幂等请求指纹（刻意排除顶层 stream 字段，允许 JSON 与 SSE 跨格式重放）。 */
export function computeIdempotencyRequestHash(sessionId: string, rawBody: string | undefined, scope?: string): string {
	const text = rawBody?.trim() ? rawBody : "{}";
	let payload: unknown;
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			payload = {
				...(scope ? { scope } : {}),
				session_id: sessionId,
				body: canonicalizeJsonValue(parsed, new Set(["stream"])),
			};
		} else {
			payload = {
				...(scope ? { scope } : {}),
				session_id: sessionId,
				raw_body: rawBody ?? "",
			};
		}
	} catch {
		payload = {
			...(scope ? { scope } : {}),
			session_id: sessionId,
			raw_body: rawBody ?? "",
		};
	}
	return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}
