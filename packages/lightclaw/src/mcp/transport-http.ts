import { redactSecrets } from "../redaction.js";
import {
	type JsonRpcNotification,
	type JsonRpcRequest,
	type JsonRpcResponse,
	type McpRequestOptions,
	McpRpcError,
	McpSessionExpiredError,
	type McpTransport,
} from "./types.js";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 2048;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DELETE_TIMEOUT_MS = 3_000;

export interface HttpTransportOptions {
	url: string;
	headers: Readonly<Record<string, string>>;
	defaultTimeoutMs?: number;
	fetchFn?: typeof fetch;
}

function parseRpcPayload(rawJson: string, expectedId: number): unknown {
	const parsed: unknown = JSON.parse(rawJson);
	const candidates = Array.isArray(parsed) ? parsed : [parsed];
	for (const item of candidates) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const message = item as Partial<JsonRpcResponse>;
		if (message.id !== expectedId) continue;
		if (message.error) {
			throw new McpRpcError(message.error.code, redactSecrets(message.error.message), message.error.data);
		}
		return message.result;
	}
	return undefined;
}

async function readBoundedText(response: Response, limitBytes: number): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let totalBytes = 0;
	let output = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			totalBytes += value.byteLength;
			if (totalBytes > limitBytes) {
				await reader.cancel();
				throw new Error(`MCP HTTP 响应体超过 ${limitBytes} 字节限制`);
			}
			output += decoder.decode(value, { stream: true });
		}
		output += decoder.decode();
		return output;
	} finally {
		reader.releaseLock();
	}
}

export class StreamableHttpMcpTransport implements McpTransport {
	private nextId = 1;
	private open = false;
	private closed = false;
	private sessionId: string | undefined;
	private protocolVersion: string | undefined;
	private readonly fetchImpl: typeof fetch;

	constructor(private readonly options: HttpTransportOptions) {
		this.fetchImpl = options.fetchFn ?? fetch;
	}

	get isOpen(): boolean {
		return this.open && !this.closed;
	}

	get currentSessionId(): string | undefined {
		return this.sessionId;
	}

	setProtocolVersion(version: string): void {
		this.protocolVersion = version;
	}

	async start(): Promise<void> {
		this.closed = false;
		this.open = true;
		this.sessionId = undefined;
	}

	private buildHeaders(): Record<string, string> {
		const headers: Record<string, string> = {
			...this.options.headers,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		};
		if (this.protocolVersion) headers["MCP-Protocol-Version"] = this.protocolVersion;
		if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
		return headers;
	}

	private captureSessionId(response: Response): void {
		const nextSession = response.headers.get("mcp-session-id")?.trim();
		if (nextSession) this.sessionId = nextSession;
	}

	private createCombinedSignal(
		timeoutMs: number,
		external?: AbortSignal,
	): { signal: AbortSignal; cleanup: () => void; wasTimeout: () => boolean } {
		const controller = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort(new Error(`MCP HTTP 请求超时（${timeoutMs}ms）`));
		}, timeoutMs);
		timer.unref();

		const onExternalAbort = () => {
			controller.abort(external?.reason ?? new Error("MCP HTTP 请求已取消"));
		};
		if (external) {
			if (external.aborted) onExternalAbort();
			else external.addEventListener("abort", onExternalAbort, { once: true });
		}
		return {
			signal: controller.signal,
			wasTimeout: () => timedOut,
			cleanup: () => {
				clearTimeout(timer);
				external?.removeEventListener("abort", onExternalAbort);
			},
		};
	}

	private sendCancelBestEffort(requestId: number, reason: string): void {
		if (!this.isOpen) return;
		const frame: JsonRpcNotification = {
			jsonrpc: "2.0",
			method: "notifications/cancelled",
			params: { requestId, reason },
		};
		void this.fetchImpl(this.options.url, {
			method: "POST",
			headers: this.buildHeaders(),
			body: JSON.stringify(frame),
			redirect: "error",
			signal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
		}).catch(() => {});
	}

	private async readSseResponse(response: Response, expectedId: number): Promise<unknown> {
		if (!response.body) throw new Error("MCP HTTP SSE 响应缺少 body");
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let totalBytes = 0;
		let buffer = "";

		const processEventBlock = (block: string): { matched: boolean; value?: unknown } => {
			const dataLines: string[] = [];
			for (const rawLine of block.split("\n")) {
				if (!rawLine || rawLine.startsWith(":")) continue;
				if (rawLine.startsWith("data:")) {
					dataLines.push(rawLine.slice(5).replace(/^ /, ""));
				}
			}
			if (dataLines.length === 0) return { matched: false };
			const payloadText = dataLines.join("\n").trim();
			if (!payloadText) return { matched: false };

			let parsed: unknown;
			try {
				parsed = JSON.parse(payloadText);
			} catch {
				return { matched: false };
			}
			const candidates = Array.isArray(parsed) ? parsed : [parsed];
			for (const item of candidates) {
				if (!item || typeof item !== "object" || Array.isArray(item)) continue;
				const message = item as Partial<JsonRpcResponse>;
				if (message.id !== expectedId) continue;
				if (message.error) {
					throw new McpRpcError(message.error.code, redactSecrets(message.error.message), message.error.data);
				}
				return { matched: true, value: message.result };
			}
			return { matched: false };
		};

		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				totalBytes += value.byteLength;
				if (totalBytes > MAX_RESPONSE_BYTES) {
					await reader.cancel();
					throw new Error(`MCP HTTP SSE 响应超过 ${MAX_RESPONSE_BYTES} 字节限制`);
				}
				buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
				while (true) {
					const separatorIndex = buffer.indexOf("\n\n");
					if (separatorIndex === -1) break;
					const block = buffer.slice(0, separatorIndex);
					buffer = buffer.slice(separatorIndex + 2);
					const outcome = processEventBlock(block);
					if (outcome.matched) {
						await reader.cancel();
						return outcome.value;
					}
				}
			}
			buffer += decoder.decode().replace(/\r\n/g, "\n").replace(/\r/g, "\n");
			if (buffer.trim()) {
				const outcome = processEventBlock(buffer);
				if (outcome.matched) return outcome.value;
			}
			throw new Error(`MCP HTTP SSE 流结束时未收到请求 ${expectedId} 的响应`);
		} finally {
			reader.releaseLock();
		}
	}

	async request<T>(method: string, params?: Record<string, unknown>, options?: McpRequestOptions): Promise<T> {
		if (!this.isOpen) throw new Error("MCP HTTP 传输未连接");
		if (options?.signal?.aborted) throw new Error("MCP 请求在发送前已取消");

		const id = this.nextId++;
		const timeoutMs = options?.timeoutMs ?? this.options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		const frame: JsonRpcRequest = {
			jsonrpc: "2.0",
			id,
			method,
			...(params !== undefined ? { params } : {}),
		};
		const { signal, cleanup, wasTimeout } = this.createCombinedSignal(timeoutMs, options?.signal);

		try {
			const response = await this.fetchImpl(this.options.url, {
				method: "POST",
				headers: this.buildHeaders(),
				body: JSON.stringify(frame),
				redirect: "error",
				signal,
			});

			if (response.status === 404 && this.sessionId) {
				this.sessionId = undefined;
				await response.body?.cancel();
				throw new McpSessionExpiredError();
			}

			this.captureSessionId(response);

			if (!response.ok) {
				let detail = "";
				try {
					detail = redactSecrets(await readBoundedText(response, MAX_ERROR_BODY_BYTES));
				} catch {}
				throw new Error(`MCP HTTP 请求 ${method} 失败（HTTP ${response.status}）${detail ? `: ${detail}` : ""}`);
			}

			const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
			if (contentType.includes("application/json")) {
				const rawText = await readBoundedText(response, MAX_RESPONSE_BYTES);
				const result = parseRpcPayload(rawText, id);
				if (result === undefined && !rawText.includes('"result":')) {
					throw new Error(`MCP HTTP JSON 响应缺少请求 ${id} 的结果`);
				}
				return result as T;
			}
			if (contentType.includes("text/event-stream")) {
				return (await this.readSseResponse(response, id)) as T;
			}

			await response.body?.cancel();
			throw new Error(`MCP HTTP 响应 Content-Type 不受支持：${contentType || "(空)"}`);
		} catch (error) {
			if (signal.aborted && !(error instanceof McpSessionExpiredError)) {
				const reason = wasTimeout() ? `Timed out after ${timeoutMs}ms` : "Aborted by caller";
				this.sendCancelBestEffort(id, reason);
				throw new Error(wasTimeout() ? `MCP 请求 ${method} 超时（${timeoutMs}ms）` : `MCP 请求 ${method} 已取消`);
			}
			throw error;
		} finally {
			cleanup();
		}
	}

	async notify(method: string, params?: Record<string, unknown>): Promise<void> {
		if (!this.isOpen) throw new Error("MCP HTTP 传输未连接");
		const frame: JsonRpcNotification = {
			jsonrpc: "2.0",
			method,
			...(params !== undefined ? { params } : {}),
		};
		const timeoutMs = this.options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		const response = await this.fetchImpl(this.options.url, {
			method: "POST",
			headers: this.buildHeaders(),
			body: JSON.stringify(frame),
			redirect: "error",
			signal: AbortSignal.timeout(timeoutMs),
		});

		if (response.status === 404 && this.sessionId) {
			this.sessionId = undefined;
			await response.body?.cancel();
			throw new McpSessionExpiredError();
		}
		this.captureSessionId(response);

		if (response.status === 200 || response.status === 202 || response.status === 204) {
			await response.body?.cancel();
			return;
		}

		let detail = "";
		try {
			detail = redactSecrets(await readBoundedText(response, MAX_ERROR_BODY_BYTES));
		} catch {}
		throw new Error(`MCP HTTP 通知 ${method} 失败（HTTP ${response.status}）${detail ? `: ${detail}` : ""}`);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.open = false;
		const activeSessionId = this.sessionId;
		this.sessionId = undefined;
		if (!activeSessionId) return;

		const headers: Record<string, string> = {
			...this.options.headers,
			"Mcp-Session-Id": activeSessionId,
			...(this.protocolVersion ? { "MCP-Protocol-Version": this.protocolVersion } : {}),
		};
		try {
			const response = await this.fetchImpl(this.options.url, {
				method: "DELETE",
				headers,
				redirect: "error",
				signal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
			});
			await response.body?.cancel();
		} catch {
			// Best-effort DELETE session cleanup; servers may return 405 or already terminate.
		}
	}
}
