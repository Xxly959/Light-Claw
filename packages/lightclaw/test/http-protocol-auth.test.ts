import { describe, expect, it } from "vitest";
import { extractPresentedApiKey, HttpApiKeyAuthenticator, parseHttpApiKeys } from "../src/http/auth.js";
import { buildOpenApiDocument, renderOfflineDocsHtml } from "../src/http/openapi.js";
import {
	computeIdempotencyRequestHash,
	envelopeError,
	envelopeSuccess,
	extractIdempotencyKey,
	HttpApiError,
	parseJsonBody,
	resolveRequestId,
	toErrorResponse,
} from "../src/http/protocol.js";
import {
	CreateSessionBodySchema,
	parseCursorLimitParam,
	SendMessageBodySchema,
	validateSchema,
	validateSessionIdParam,
} from "../src/http/schemas.js";

describe("HTTP 协议信封、错误码、TypeBox 校验与 OpenAPI 离线文档", () => {
	it("生成统一请求/响应信封与 X-Request-Id", () => {
		expect(resolveRequestId({ "x-request-id": "req-abc-123" })).toBe("req-abc-123");
		expect(resolveRequestId({ "x-request-id": "bad header with spaces" })).toMatch(/^[0-9a-f-]{36}$/);

		const ok = envelopeSuccess(201, "req-1", { id: "s1" }, "created");
		expect(ok.status).toBe(201);
		expect(ok.headers["X-Request-Id"]).toBe("req-1");
		expect(JSON.parse(ok.body)).toEqual({
			code: "OK",
			message: "created",
			request_id: "req-1",
			data: { id: "s1" },
		});

		const err = toErrorResponse(new HttpApiError(404, "SESSION_NOT_FOUND", "not found", { id: "s1" }), "req-2");
		expect(err.status).toBe(404);
		expect(JSON.parse(err.body)).toEqual({
			code: "SESSION_NOT_FOUND",
			message: "not found",
			request_id: "req-2",
			details: { id: "s1" },
		});

		const fallback = envelopeError(500, "INTERNAL_ERROR", "req-3", "boom");
		expect(fallback.status).toBe(500);
	});

	it("TypeBox 严格校验请求体与路径/分页参数，拒绝非法 JSON 或超大载荷", () => {
		expect(parseJsonBody("", 1024)).toEqual({});
		expect(() => parseJsonBody("[1,2]", 1024)).toThrow(HttpApiError);
		expect(() => parseJsonBody("{bad", 1024)).toThrow(HttpApiError);
		try {
			parseJsonBody("a".repeat(200), 64);
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(HttpApiError);
			expect((error as HttpApiError).code).toBe("PAYLOAD_TOO_LARGE");
			expect((error as HttpApiError).status).toBe(413);
		}

		expect(validateSchema(CreateSessionBodySchema, { title: "demo", model_provider: "faux" })).toEqual({
			title: "demo",
			model_provider: "faux",
		});
		expect(() => validateSchema(CreateSessionBodySchema, { unknown_field: 1 })).toThrow(HttpApiError);

		expect(validateSchema(SendMessageBodySchema, { content: "hello", stream: true })).toEqual({
			content: "hello",
			stream: true,
		});
		try {
			validateSchema(SendMessageBodySchema, { content: "" });
			expect.unreachable();
		} catch (error) {
			const apiErr = error as HttpApiError;
			expect(apiErr.code).toBe("INVALID_ARGUMENT");
			expect(apiErr.status).toBe(400);
			expect(apiErr.details).toBeTruthy();
		}

		expect(validateSessionIdParam("sess_01-AB")).toBe("sess_01-AB");
		expect(() => validateSessionIdParam("../etc/passwd")).toThrow(HttpApiError);
		expect(parseCursorLimitParam("30", 20, 100)).toBe(30);
		expect(() => parseCursorLimitParam("999", 20, 100)).toThrow(HttpApiError);
	});

	it("API Key 鉴权解析 user_id、校验冲突并恒定时间比较", () => {
		const map = parseHttpApiKeys({
			keysCsv: "key_alice_123456:alice, key_bob_123456:bob",
			keysJson: JSON.stringify({ key_carol_123456: "carol" }),
		});
		expect(map).toEqual({
			key_alice_123456: "alice",
			key_bob_123456: "bob",
			key_carol_123456: "carol",
		});

		expect(() => parseHttpApiKeys({ keysCsv: "short:alice" })).toThrow();
		expect(() => parseHttpApiKeys({ keysCsv: "key_dup_123456:alice,key_dup_123456:bob" })).toThrow("冲突");

		expect(extractPresentedApiKey({ authorization: "Bearer key_alice_123456" })).toBe("key_alice_123456");
		expect(extractPresentedApiKey({ "x-api-key": "key_bob_123456" })).toBe("key_bob_123456");

		const auth = new HttpApiKeyAuthenticator(map);
		expect(auth.authenticate({ authorization: "Bearer key_alice_123456" })?.userId).toBe("alice");
		expect(auth.authenticate({ "x-api-key": "key_carol_123456" })?.userId).toBe("carol");
		expect(auth.authenticate({ authorization: "Bearer wrong_key_123456" })).toBeUndefined();
		expect(auth.authenticate({})).toBeUndefined();
	});

	it("生成 OpenAPI 3.1.0 文档与零外部 CDN 依赖的离线 /docs HTML", () => {
		const doc = buildOpenApiDocument({ version: "1.2.3" });
		expect(doc.openapi).toBe("3.1.0");
		const paths = doc.paths as Record<string, unknown>;
		expect(Object.keys(paths)).toEqual(
			expect.arrayContaining([
				"/healthz",
				"/readyz",
				"/metrics",
				"/openapi.json",
				"/docs",
				"/api/v1/sessions",
				"/api/v1/sessions/{session_id}",
				"/api/v1/sessions/{session_id}/messages",
			]),
		);

		const html = renderOfflineDocsHtml();
		expect(html).toContain("/openapi.json");
		expect(html).not.toMatch(/https?:\/\//i);
	});

	it("校验 Idempotency-Key 格式且请求指纹排除 stream 字段", () => {
		expect(extractIdempotencyKey({})).toBeUndefined();
		expect(extractIdempotencyKey({ "idempotency-key": "  req-key_01:abc.xyz  " })).toBe("req-key_01:abc.xyz");
		expect(() => extractIdempotencyKey({ "idempotency-key": "   " })).toThrow(HttpApiError);
		expect(() => extractIdempotencyKey({ "idempotency-key": "bad key with spaces" })).toThrow(HttpApiError);
		expect(() => extractIdempotencyKey({ "idempotency-key": "k".repeat(129) })).toThrow(HttpApiError);

		const hNoStream = computeIdempotencyRequestHash("sess-1", JSON.stringify({ content: "hello" }));
		const hStreamTrue = computeIdempotencyRequestHash("sess-1", JSON.stringify({ stream: true, content: "hello" }));
		const hStreamFalse = computeIdempotencyRequestHash("sess-1", JSON.stringify({ content: "hello", stream: false }));
		expect(hStreamTrue).toBe(hNoStream);
		expect(hStreamFalse).toBe(hNoStream);

		const hDifferentContent = computeIdempotencyRequestHash("sess-1", JSON.stringify({ content: "world" }));
		const hDifferentSession = computeIdempotencyRequestHash("sess-2", JSON.stringify({ content: "hello" }));
		expect(hDifferentContent).not.toBe(hNoStream);
		expect(hDifferentSession).not.toBe(hNoStream);
	});
});
