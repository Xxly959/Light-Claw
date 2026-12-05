import { randomUUID } from "node:crypto";

export type HttpErrorCode =
	| "OK"
	| "INVALID_ARGUMENT"
	| "UNAUTHORIZED"
	| "FORBIDDEN"
	| "SESSION_NOT_FOUND"
	| "METHOD_NOT_ALLOWED"
	| "CONFLICT"
	| "PAYLOAD_TOO_LARGE"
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
		return envelopeError(error.status, error.code, requestId, error.message, error.details);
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
