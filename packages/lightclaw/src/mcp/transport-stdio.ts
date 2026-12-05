import { type ChildProcess, spawn } from "node:child_process";
import { redactSecrets } from "../redaction.js";
import {
	type JsonRpcNotification,
	type JsonRpcRequest,
	type JsonRpcResponse,
	type McpRequestOptions,
	McpRpcError,
	type McpTransport,
} from "./types.js";

const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 4096;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 1_500;

export const SAFE_SUBPROCESS_ENV_KEYS: readonly string[] = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"LANG",
	"LC_ALL",
	"TZ",
	"TMPDIR",
	"NODE_ENV",
	"SSL_CERT_FILE",
	"NODE_EXTRA_CA_CERTS",
];

/**
 * 构造隔离的 stdio 子进程环境变量：仅透传安全基础变量与显式配置的覆盖项，
 * 默认不泄露 LIGHTCLAW_* 或模型 API Key。
 */
export function buildIsolatedSubprocessEnv(
	overrides: Readonly<Record<string, string>>,
	hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const result: Record<string, string> = {};
	for (const key of SAFE_SUBPROCESS_ENV_KEYS) {
		const value = hostEnv[key];
		if (value !== undefined) result[key] = value;
	}
	for (const [key, value] of Object.entries(overrides)) {
		result[key] = value;
	}
	return result;
}

interface PendingCall {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer?: NodeJS.Timeout;
	cleanupAbort?: () => void;
}

export interface StdioTransportOptions {
	command: string;
	args?: readonly string[];
	cwd?: string;
	env: Readonly<Record<string, string>>;
	defaultTimeoutMs?: number;
}

export class StdioMcpTransport implements McpTransport {
	private child: ChildProcess | undefined;
	private nextId = 1;
	private open = false;
	private closing = false;
	private readonly pending = new Map<number, PendingCall>();
	private stdoutBuffer: Buffer = Buffer.alloc(0);
	private stderrChunks: string[] = [];
	private stderrBytes = 0;

	constructor(private readonly options: StdioTransportOptions) {}

	get isOpen(): boolean {
		return this.open && !this.closing;
	}

	async start(): Promise<void> {
		if (this.open) return;
		this.closing = false;
		const child = spawn(this.options.command, [...(this.options.args ?? [])], {
			stdio: ["pipe", "pipe", "pipe"],
			env: buildIsolatedSubprocessEnv(this.options.env),
			cwd: this.options.cwd,
			shell: false,
		});
		this.child = child;

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const onSpawn = () => {
				if (settled) return;
				settled = true;
				cleanupInit();
				this.open = true;
				this.attachChildListeners(child);
				resolve();
			};
			const onError = (error: Error) => {
				if (settled) return;
				settled = true;
				cleanupInit();
				this.open = false;
				reject(new Error(`无法启动 MCP stdio 进程（${this.options.command}）：${redactSecrets(error.message)}`));
			};
			const cleanupInit = () => {
				child.off("spawn", onSpawn);
				child.off("error", onError);
			};
			child.once("spawn", onSpawn);
			child.once("error", onError);
		});
	}

	private attachChildListeners(child: ChildProcess): void {
		child.stdout?.on("data", (chunk: Buffer) => {
			this.handleStdoutChunk(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			this.appendStderr(chunk.toString("utf8"));
		});
		child.on("error", (error) => {
			this.failAllPending(`MCP stdio 进程异常：${redactSecrets(error.message)}`);
		});
		child.on("close", (code, signal) => {
			this.open = false;
			const suffix = this.stderrTail() ? `；stderr: ${this.stderrTail()}` : "";
			this.failAllPending(`MCP stdio 进程已退出（code=${String(code)}, signal=${String(signal)}）${suffix}`);
		});
	}

	private appendStderr(text: string): void {
		if (!text) return;
		this.stderrChunks.push(text);
		this.stderrBytes += Buffer.byteLength(text, "utf8");
		while (this.stderrBytes > MAX_STDERR_BYTES && this.stderrChunks.length > 0) {
			const removed = this.stderrChunks.shift()!;
			this.stderrBytes -= Buffer.byteLength(removed, "utf8");
		}
	}

	private stderrTail(): string {
		const raw = this.stderrChunks.join("").trim();
		return raw ? redactSecrets(raw.slice(-1024)) : "";
	}

	private failAllPending(reason: string): void {
		for (const [id, entry] of this.pending) {
			this.pending.delete(id);
			if (entry.timer) clearTimeout(entry.timer);
			entry.cleanupAbort?.();
			entry.reject(new Error(reason));
		}
	}

	private handleStdoutChunk(chunk: Buffer): void {
		this.stdoutBuffer = this.stdoutBuffer.length === 0 ? chunk : Buffer.concat([this.stdoutBuffer, chunk]);
		if (this.stdoutBuffer.length > MAX_MESSAGE_BYTES && !this.stdoutBuffer.includes(0x0a)) {
			this.stdoutBuffer = Buffer.alloc(0);
			this.failAllPending(`MCP stdio 单条响应超过 ${MAX_MESSAGE_BYTES} 字节限制`);
			void this.close();
			return;
		}
		while (true) {
			const newlineIndex = this.stdoutBuffer.indexOf(0x0a);
			if (newlineIndex === -1) break;
			const lineBuffer = this.stdoutBuffer.subarray(0, newlineIndex);
			this.stdoutBuffer = this.stdoutBuffer.subarray(newlineIndex + 1);
			if (lineBuffer.length > MAX_MESSAGE_BYTES) {
				this.failAllPending(`MCP stdio 单条响应超过 ${MAX_MESSAGE_BYTES} 字节限制`);
				continue;
			}
			const line = lineBuffer.toString("utf8").replace(/\r$/, "").trim();
			if (!line) continue;
			this.handleJsonLine(line);
		}
	}

	private handleJsonLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		const message = parsed as Record<string, unknown>;

		// 处理服务端发来的请求（仅响应 ping，其余一律返回 -32601 避免阻塞或越权）。
		if (typeof message.method === "string" && "id" in message && message.id !== undefined) {
			const requestId = message.id as number | string | null;
			if (message.method === "ping") {
				this.writeFrame({ jsonrpc: "2.0", id: requestId, result: {} });
			} else {
				this.writeFrame({
					jsonrpc: "2.0",
					id: requestId,
					error: { code: -32601, message: `Method not supported by LightClaw client: ${message.method}` },
				});
			}
			return;
		}

		if (!("id" in message) || typeof message.id !== "number") return;
		const pending = this.pending.get(message.id);
		if (!pending) return;
		this.pending.delete(message.id);
		if (pending.timer) clearTimeout(pending.timer);
		pending.cleanupAbort?.();

		const response = message as unknown as JsonRpcResponse;
		if (response.error) {
			pending.reject(
				new McpRpcError(response.error.code, redactSecrets(response.error.message), response.error.data),
			);
			return;
		}
		pending.resolve(response.result);
	}

	private writeFrame(payload: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse): void {
		const stdin = this.child?.stdin;
		if (!stdin || stdin.destroyed || !stdin.writable) {
			throw new Error("MCP stdio 输入流不可写");
		}
		stdin.write(`${JSON.stringify(payload)}\n`);
	}

	private sendCancelBestEffort(requestId: number, reason: string): void {
		if (!this.isOpen) return;
		try {
			this.writeFrame({
				jsonrpc: "2.0",
				method: "notifications/cancelled",
				params: { requestId, reason },
			});
		} catch {
			// Ignore best-effort cancellation write errors on closing transports.
		}
	}

	async request<T>(method: string, params?: Record<string, unknown>, options?: McpRequestOptions): Promise<T> {
		if (!this.isOpen) throw new Error("MCP stdio 传输未连接");
		if (options?.signal?.aborted) throw new Error("MCP 请求在发送前已取消");

		const id = this.nextId++;
		const timeoutMs = options?.timeoutMs ?? this.options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		const frame: JsonRpcRequest = {
			jsonrpc: "2.0",
			id,
			method,
			...(params !== undefined ? { params } : {}),
		};

		return await new Promise<T>((resolve, reject) => {
			const entry: PendingCall = {
				resolve: (value) => resolve(value as T),
				reject,
			};

			entry.timer = setTimeout(() => {
				if (!this.pending.delete(id)) return;
				entry.cleanupAbort?.();
				this.sendCancelBestEffort(id, `Timed out after ${timeoutMs}ms`);
				reject(new Error(`MCP 请求 ${method} 超时（${timeoutMs}ms）`));
			}, timeoutMs);
			entry.timer.unref();

			if (options?.signal) {
				const onAbort = () => {
					if (!this.pending.delete(id)) return;
					if (entry.timer) clearTimeout(entry.timer);
					this.sendCancelBestEffort(id, "Aborted by caller");
					reject(new Error(`MCP 请求 ${method} 已取消`));
				};
				options.signal.addEventListener("abort", onAbort, { once: true });
				entry.cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
			}

			this.pending.set(id, entry);
			try {
				this.writeFrame(frame);
			} catch (error) {
				if (this.pending.delete(id)) {
					if (entry.timer) clearTimeout(entry.timer);
					entry.cleanupAbort?.();
					reject(error instanceof Error ? error : new Error(String(error)));
				}
			}
		});
	}

	async notify(method: string, params?: Record<string, unknown>): Promise<void> {
		if (!this.isOpen) throw new Error("MCP stdio 传输未连接");
		const frame: JsonRpcNotification = {
			jsonrpc: "2.0",
			method,
			...(params !== undefined ? { params } : {}),
		};
		this.writeFrame(frame);
	}

	async close(): Promise<void> {
		if (this.closing) return;
		this.closing = true;
		this.open = false;
		this.failAllPending("MCP stdio 传输已关闭");

		const child = this.child;
		this.child = undefined;
		if (!child || child.exitCode !== null || child.signalCode !== null) return;

		try {
			child.stdin?.end();
		} catch {}

		await new Promise<void>((resolve) => {
			let done = false;
			let termTimer: NodeJS.Timeout | undefined;
			let killTimer: NodeJS.Timeout | undefined;
			const finish = () => {
				if (done) return;
				done = true;
				if (termTimer) clearTimeout(termTimer);
				if (killTimer) clearTimeout(killTimer);
				child.off("close", finish);
				child.off("exit", finish);
				resolve();
			};
			child.once("close", finish);
			child.once("exit", finish);

			termTimer = setTimeout(() => {
				try {
					child.kill("SIGTERM");
				} catch {}
				killTimer = setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch {}
					finish();
				}, CLOSE_GRACE_MS);
				killTimer.unref();
			}, CLOSE_GRACE_MS);
			termTimer.unref();
		});
	}
}
