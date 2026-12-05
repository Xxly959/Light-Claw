import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@mariozechner/pi-ai";
import { type FauxProviderRegistration, fauxAssistantMessage } from "@mariozechner/pi-ai";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { type AgentRunner, type AgentRunnerOverrides, type AgentRunResult, releaseRunner } from "../agent.js";
import type { GlobalRunScheduler, SchedulerLease } from "../concurrency/scheduler.js";
import type { LightClawConfig } from "../config.js";
import type { GoalStore } from "../goals/store.js";
import {
	InMemorySessionLock,
	SessionLockAbortedError,
	type SessionLockLease,
	type SessionLockProvider,
} from "../redis/session-lock.js";
import type { SandboxConfig } from "../sandbox.js";
import {
	type BeginIdempotencyInput,
	type BeginIdempotencyResult,
	type CompleteIdempotencyInput,
	INTERRUPTED_MESSAGE_CONTENT,
	type MessageRecord,
	type ReconciledInterruptedSession,
	type ReleaseIdempotencyInput,
	type RenewIdempotencyLeaseInput,
	type SessionRecord,
	type SessionRepository,
	StaleFencingTokenError,
} from "../storage/session-repository.js";
import type { ChannelStore } from "../store.js";
import type { ChatContext } from "../transport.js";
import { HttpApiError } from "./protocol.js";

export interface SessionDto {
	id: string;
	user_id: string;
	title: string;
	model_provider: string;
	model_id: string;
	message_count: number;
	total_input_tokens: number;
	total_output_tokens: number;
	total_cost_usd: number;
	created_at: string;
	updated_at: string;
}

export interface MessageDto {
	id: number;
	session_id: string;
	user_id: string;
	seq: number;
	role: MessageRecord["role"];
	content: string;
	request_id?: string;
	model_id?: string;
	input_tokens: number;
	output_tokens: number;
	cost_usd: number;
	stop_reason?: string;
	created_at: string;
}

export type SessionStreamEvent =
	| {
			event: "start";
			data: {
				request_id: string;
				session_id: string;
				user_message: MessageDto;
			};
	  }
	| {
			event: "delta";
			data: {
				text: string;
			};
	  }
	| {
			event: "tool";
			data: {
				id: string;
				tool_name: string;
				status: string;
				duration_ms?: number;
				detail?: string;
			};
	  }
	| {
			event: "done";
			data: {
				session_id: string;
				user_message: MessageDto;
				assistant_message: MessageDto;
			};
	  }
	| {
			event: "error";
			data: {
				code: string;
				message: string;
				stop_reason: string;
				assistant_message?: MessageDto;
			};
	  };

export interface SendSessionMessageInput {
	userId: string;
	sessionId: string;
	content: string;
	requestId: string;
	signal?: AbortSignal;
	onEvent?: (event: SessionStreamEvent) => void;
	onBeforeDone?: (result: SendSessionMessageResult) => Promise<void> | void;
}

export interface SendSessionMessageResult {
	session_id: string;
	user_message: MessageDto;
	assistant_message: MessageDto;
}

export interface HttpSessionServiceOptions {
	config: LightClawConfig;
	workingDir: string;
	controlDir: string;
	repository: SessionRepository;
	scheduler: GlobalRunScheduler;
	getOrCreateRunner(channelId: string): {
		runner: AgentRunner;
		store: ChannelStore;
		goals: GoalStore;
		release: () => void;
	};
	releaseChannelState(channelId: string): void;
	releaseRunner?: (channelDir: string) => void;
	sessionLock?: SessionLockProvider;
	sandbox?: SandboxConfig;
	fauxProvider?: FauxProviderRegistration;
	/** 允许显式测试注入模型；未传且处于 faux 模式时自动使用 fauxProvider.getModel()。 */
	modelOverride?: Model<Api>;
	runnerOverrides?: AgentRunnerOverrides;
}

export function httpChannelIdForSession(sessionId: string): string {
	return `http-${sessionId}`;
}

export function toSessionDto(record: SessionRecord): SessionDto {
	return {
		id: record.id,
		user_id: record.userId,
		title: record.title,
		model_provider: record.modelProvider,
		model_id: record.modelId,
		message_count: record.messageCount,
		total_input_tokens: record.totalInputTokens,
		total_output_tokens: record.totalOutputTokens,
		total_cost_usd: record.totalCostUsd,
		created_at: record.createdAt,
		updated_at: record.updatedAt,
	};
}

export function toMessageDto(record: MessageRecord): MessageDto {
	return {
		id: record.id,
		session_id: record.sessionId,
		user_id: record.userId,
		seq: record.seq,
		role: record.role,
		content: record.content,
		...(record.requestId !== undefined ? { request_id: record.requestId } : {}),
		...(record.modelId !== undefined ? { model_id: record.modelId } : {}),
		input_tokens: record.inputTokens,
		output_tokens: record.outputTokens,
		cost_usd: record.costUsd,
		...(record.stopReason !== undefined ? { stop_reason: record.stopReason } : {}),
		created_at: record.createdAt,
	};
}

function extractLastUserText(messages: ReadonlyArray<{ role: string; content: unknown }>): string {
	for (let idx = messages.length - 1; idx >= 0; idx--) {
		const msg = messages[idx];
		if (msg.role !== "user") continue;
		if (typeof msg.content === "string") return msg.content;
		if (Array.isArray(msg.content)) {
			return msg.content
				.map((part) =>
					part && typeof part === "object" && "text" in part
						? String((part as { text?: unknown }).text ?? "")
						: "",
				)
				.join("");
		}
		return "";
	}
	return "";
}

function sleepWithAbort(ms: number, signal: AbortSignal | undefined): Promise<void> {
	if (ms <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref();
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export class HttpSessionService {
	private readonly sessionLock: SessionLockProvider;
	private readonly releaseRunnerFn: (channelDir: string) => void;
	private readonly lastSessionFencingTokens = new Map<string, number>();
	private readonly activeAborts = new Map<string, Set<AbortController>>();
	private lastIdempotencyPurgeAt = 0;
	private inFlightFauxRuns = 0;

	constructor(private readonly options: HttpSessionServiceOptions) {
		this.sessionLock =
			options.sessionLock ?? new InMemorySessionLock({ waitTimeoutMs: options.config.sessionLockWaitMs });
		this.releaseRunnerFn = options.releaseRunner ?? releaseRunner;
	}

	get idempotencyTtlMs(): number {
		return this.options.config.idempotencyTtlMs ?? 86_400_000;
	}

	get idempotencyLeaseMs(): number {
		return this.options.config.idempotencyLeaseMs ?? 60_000;
	}

	async beginIdempotency(input: BeginIdempotencyInput): Promise<BeginIdempotencyResult> {
		const now = input.now ?? new Date();
		if (now.getTime() - this.lastIdempotencyPurgeAt >= 300_000) {
			this.lastIdempotencyPurgeAt = now.getTime();
			void this.options.repository.purgeExpiredIdempotencyKeys(now).catch(() => {});
		}
		return await this.options.repository.beginIdempotency(input);
	}

	async renewIdempotencyLease(input: RenewIdempotencyLeaseInput): Promise<boolean> {
		return await this.options.repository.renewIdempotencyLease(input);
	}

	async completeIdempotency(input: CompleteIdempotencyInput): Promise<boolean> {
		return await this.options.repository.completeIdempotency(input);
	}

	async releaseIdempotency(input: ReleaseIdempotencyInput): Promise<boolean> {
		return await this.options.repository.releaseIdempotency(input);
	}

	async purgeExpiredIdempotencyKeys(now?: Date): Promise<number> {
		return await this.options.repository.purgeExpiredIdempotencyKeys(now);
	}

	async createSession(
		userId: string,
		input: { title?: string; model_provider?: string; model_id?: string },
	): Promise<SessionDto> {
		const isMock = this.options.config.llmMode === "mock" && Boolean(this.options.fauxProvider);
		const modelProvider = input.model_provider ?? (isMock ? "faux" : this.options.config.modelProvider);
		const modelId =
			input.model_id ??
			(isMock ? (this.options.fauxProvider?.getModel().id ?? "faux-1") : this.options.config.modelId);
		const record = await this.options.repository.createSession({
			userId,
			title: input.title,
			modelProvider,
			modelId,
		});
		return toSessionDto(record);
	}

	async listSessions(
		userId: string,
		options: { limit?: number; cursor?: string },
	): Promise<{ items: SessionDto[]; next_cursor?: string; has_more: boolean }> {
		const page = await this.options.repository.listSessionsForUser(userId, options);
		return {
			items: page.items.map(toSessionDto),
			...(page.nextCursor ? { next_cursor: page.nextCursor } : {}),
			has_more: page.hasMore,
		};
	}

	async getSession(userId: string, sessionId: string): Promise<SessionDto> {
		const session = await this.options.repository.getSessionForUser(sessionId, userId);
		if (!session) {
			throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话不存在或无权访问");
		}
		return toSessionDto(session);
	}

	async listMessages(
		userId: string,
		sessionId: string,
		options: { limit?: number; cursor?: string },
	): Promise<{ session: SessionDto; items: MessageDto[]; next_cursor?: string; has_more: boolean }> {
		const session = await this.options.repository.getSessionForUser(sessionId, userId);
		if (!session) {
			throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话不存在或无权访问");
		}
		const page = await this.options.repository.listMessagesForUser(sessionId, userId, options);
		if (!page) {
			throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话不存在或无权访问");
		}
		return {
			session: toSessionDto(session),
			items: page.items.map(toMessageDto),
			...(page.nextCursor ? { next_cursor: page.nextCursor } : {}),
			has_more: page.hasMore,
		};
	}

	private evictLocalRunner(sessionId: string): void {
		const channelId = httpChannelIdForSession(sessionId);
		this.options.releaseChannelState(channelId);
		this.releaseRunnerFn(join(this.options.workingDir, channelId));
		this.lastSessionFencingTokens.delete(sessionId);
	}

	private registerAbort(sessionId: string, controller: AbortController): () => void {
		let set = this.activeAborts.get(sessionId);
		if (!set) {
			set = new Set();
			this.activeAborts.set(sessionId, set);
		}
		set.add(controller);
		return () => {
			set?.delete(controller);
			if (set?.size === 0) {
				this.activeAborts.delete(sessionId);
			}
		};
	}

	async sendMessage(input: SendSessionMessageInput): Promise<SendSessionMessageResult> {
		const existing = await this.options.repository.getSessionForUser(input.sessionId, input.userId);
		if (!existing) {
			throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话不存在或无权访问");
		}

		const abortController = new AbortController();
		const onExternalAbort = () => abortController.abort();
		if (input.signal) {
			if (input.signal.aborted) {
				abortController.abort();
			} else {
				input.signal.addEventListener("abort", onExternalAbort, { once: true });
			}
		}
		const unregisterAbort = this.registerAbort(input.sessionId, abortController);
		let sessionLease: SessionLockLease | undefined;
		let leaseLostError: StaleFencingTokenError | undefined;
		let streamStarted = false;

		try {
			try {
				sessionLease = await this.sessionLock.acquire({
					sessionId: input.sessionId,
					signal: abortController.signal,
					minFencingToken: existing.lastFencingToken,
					onLeaseLost: () => {
						const token = sessionLease?.fencingToken ?? 0;
						leaseLostError = new StaleFencingTokenError(input.sessionId, token, token + 1);
						abortController.abort();
					},
				});
			} catch (error) {
				if (error instanceof SessionLockAbortedError) {
					throw new HttpApiError(409, "CONFLICT", "请求已在排队期间取消");
				}
				throw error;
			}

			if (abortController.signal.aborted) {
				throw new HttpApiError(409, "CONFLICT", "请求已在排队期间取消");
			}

			const freshSession = await this.options.repository.getSessionForUser(input.sessionId, input.userId);
			if (!freshSession) {
				throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话不存在或无权访问");
			}

			// 跨实例缓存一致性：对比本地上次持锁 fencing token 与数据库状态；
			// 若发现已被其他实例推进（或开启 disableRunnerCache），先驱逐本地 runner 再从共享 context.jsonl 重载。
			const localToken = this.lastSessionFencingTokens.get(input.sessionId);
			const runnerStale =
				this.options.config.disableRunnerCache === true ||
				(localToken !== undefined &&
					(freshSession.lastFencingToken !== localToken ||
						(sessionLease.fencingToken !== undefined && sessionLease.fencingToken > localToken + 1)));
			if (runnerStale) {
				this.evictLocalRunner(input.sessionId);
			}

			await sessionLease.assertValid();

			// 1. 推理前先将用户消息落库（与 channel context.jsonl 双写各司其职）
			const userMessage = await this.options.repository.appendMessage({
				sessionId: input.sessionId,
				userId: input.userId,
				role: "user",
				content: input.content,
				requestId: input.requestId,
				modelId: freshSession.modelId || undefined,
				fencingToken: sessionLease.fencingToken,
			});
			if (!userMessage) {
				throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话不存在或无权访问");
			}
			const userDto = toMessageDto(userMessage);
			input.onEvent?.({
				event: "start",
				data: {
					request_id: input.requestId,
					session_id: input.sessionId,
					user_message: userDto,
				},
			});
			streamStarted = true;

			// 2. 申请全局并发准入并执行 Agent 推理
			let leasePermit: SchedulerLease | undefined;
			let streamedText = "";
			let fallbackText = "";
			let runResult: AgentRunResult | undefined;
			let caughtError: unknown;
			const channelId = httpChannelIdForSession(input.sessionId);

			try {
				leasePermit = await this.options.scheduler.acquire({
					channelId,
					signal: abortController.signal,
				});
				await sessionLease.assertValid();
				const lease = this.options.getOrCreateRunner(channelId);
				const { runner, store } = lease;
				const onAbortRun = () => runner.abort();
				abortController.signal.addEventListener("abort", onAbortRun, { once: true });

				const hasFauxProvider = Boolean(this.options.fauxProvider);
				if (hasFauxProvider) {
					this.inFlightFauxRuns += 1;
					const ttftMs = this.options.config.fauxTtftMs ?? 0;
					while ((this.options.fauxProvider?.getPendingResponseCount() ?? 0) < this.inFlightFauxRuns) {
						this.options.fauxProvider?.appendResponses([
							async (context, streamOptions) => {
								if (ttftMs > 0) {
									await sleepWithAbort(ttftMs, streamOptions?.signal);
								}
								if (streamOptions?.signal?.aborted) {
									return fauxAssistantMessage("", {
										stopReason: "aborted",
										errorMessage: "Request was aborted",
									});
								}
								const turns = context.messages.filter((msg) => msg.role === "user").length;
								const userText = extractLastUserText(context.messages);
								return fauxAssistantMessage(`[faux turn=${turns}] ${userText}`, { stopReason: "stop" });
							},
						]);
					}
				}

				try {
					const chatContext: ChatContext = {
						message: {
							text: input.content,
							rawText: input.content,
							user: input.userId,
							userName: input.userId,
							channel: channelId,
							ts: input.requestId,
							attachments: [],
						},
						channelName: channelId,
						channels: [{ id: channelId, name: freshSession.title || channelId }],
						users: [{ id: input.userId, userName: input.userId, displayName: input.userId }],
						respond: async (text) => {
							if (!streamedText && text.trim()) fallbackText = text;
						},
						replaceMessage: async (text) => {
							if (text.trim()) fallbackText = text;
						},
						respondInThread: async () => {},
						setTyping: async () => {},
						uploadFile: async () => {},
						setWorking: async () => {},
						deleteMessage: async () => {},
						recordToolStep: async (step) => {
							input.onEvent?.({
								event: "tool",
								data: {
									id: step.id,
									tool_name: step.toolName,
									status: step.status,
									duration_ms: step.durationMs,
									detail: step.detail,
								},
							});
						},
						onTextDelta: (delta) => {
							streamedText += delta;
							input.onEvent?.({
								event: "delta",
								data: { text: delta },
							});
						},
					};

					runResult = await runner.run(chatContext, store);
				} finally {
					if (hasFauxProvider) {
						this.inFlightFauxRuns = Math.max(0, this.inFlightFauxRuns - 1);
					}
					abortController.signal.removeEventListener("abort", onAbortRun);
					lease.release();
					if (this.options.config.disableRunnerCache) {
						this.evictLocalRunner(input.sessionId);
					}
				}
			} catch (error) {
				caughtError = error;
			} finally {
				leasePermit?.release();
			}

			if (leaseLostError || sessionLease.lost || caughtError instanceof StaleFencingTokenError) {
				const tokenErr =
					caughtError instanceof StaleFencingTokenError
						? caughtError
						: (leaseLostError ??
							new StaleFencingTokenError(
								input.sessionId,
								sessionLease.fencingToken ?? 0,
								(sessionLease.fencingToken ?? 0) + 1,
							));
				input.onEvent?.({
					event: "error",
					data: {
						code: "CONFLICT",
						message: tokenErr.message,
						stop_reason: "aborted",
					},
				});
				throw new HttpApiError(409, "CONFLICT", tokenErr.message, {
					reason: "stale_fencing_token",
					streamed_error_emitted: true,
				});
			}

			await sessionLease.assertValid();

			const aborted = abortController.signal.aborted || runResult?.stopReason === "aborted";
			const errored = !aborted && (Boolean(caughtError) || runResult?.stopReason === "error");
			const finalStopReason = aborted ? "aborted" : errored ? "error" : (runResult?.stopReason ?? "stop");
			const errText =
				caughtError instanceof Error
					? caughtError.message
					: caughtError !== undefined
						? String(caughtError)
						: runResult?.errorMessage;
			const finalContent =
				streamedText ||
				fallbackText ||
				(aborted ? "[aborted]" : errored ? `错误：${errText || "模型调用失败"}` : "");

			// 3. 无论成功、失败还是中断，都在结束后落库助手消息并校验 fencing token
			const assistantMessage = await this.options.repository.appendMessage({
				sessionId: input.sessionId,
				userId: input.userId,
				role: "assistant",
				content: finalContent,
				requestId: input.requestId,
				modelId: freshSession.modelId || undefined,
				inputTokens: runResult?.inputTokens ?? 0,
				outputTokens: runResult?.outputTokens ?? 0,
				costUsd: runResult?.cost ?? 0,
				stopReason: finalStopReason,
				fencingToken: sessionLease.fencingToken,
			});
			if (!assistantMessage) {
				throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话已被删除");
			}
			if (sessionLease.fencingToken !== undefined && !this.options.config.disableRunnerCache) {
				this.lastSessionFencingTokens.set(input.sessionId, sessionLease.fencingToken);
			}
			const assistantDto = toMessageDto(assistantMessage);

			if (aborted) {
				input.onEvent?.({
					event: "error",
					data: {
						code: "CONFLICT",
						message: "请求已中断",
						stop_reason: "aborted",
						assistant_message: assistantDto,
					},
				});
				throw new HttpApiError(409, "CONFLICT", "请求已中断", { assistant_message: assistantDto });
			}

			if (errored) {
				const message = errText || "上游模型调用失败";
				input.onEvent?.({
					event: "error",
					data: {
						code: "UPSTREAM_UNAVAILABLE",
						message,
						stop_reason: "error",
						assistant_message: assistantDto,
					},
				});
				throw new HttpApiError(503, "UPSTREAM_UNAVAILABLE", message, {
					user_message: userDto,
					assistant_message: assistantDto,
				});
			}

			const donePayload: SendSessionMessageResult = {
				session_id: input.sessionId,
				user_message: userDto,
				assistant_message: assistantDto,
			};
			await input.onBeforeDone?.(donePayload);
			input.onEvent?.({
				event: "done",
				data: donePayload,
			});
			return donePayload;
		} catch (error) {
			if (streamStarted && error instanceof StaleFencingTokenError) {
				input.onEvent?.({
					event: "error",
					data: {
						code: "CONFLICT",
						message: error.message,
						stop_reason: "aborted",
					},
				});
				throw new HttpApiError(409, "CONFLICT", error.message, {
					reason: "stale_fencing_token",
					streamed_error_emitted: true,
				});
			}
			throw error;
		} finally {
			await sessionLease?.release().catch(() => {});
			if (input.signal) {
				input.signal.removeEventListener("abort", onExternalAbort);
			}
			unregisterAbort();
		}
	}

	async deleteSession(userId: string, sessionId: string): Promise<boolean> {
		const existing = await this.options.repository.getSessionForUser(sessionId, userId);
		if (!existing) return false;

		const controllers = this.activeAborts.get(sessionId);
		if (controllers) {
			for (const controller of controllers) {
				controller.abort();
			}
		}

		const lease = await this.sessionLock.acquire({
			sessionId,
			minFencingToken: existing.lastFencingToken,
		});
		try {
			this.evictLocalRunner(sessionId);
			const deleted = await this.options.repository.deleteSessionForUser(sessionId, userId);
			if (deleted) {
				const channelId = httpChannelIdForSession(sessionId);
				rmSync(join(this.options.workingDir, channelId), { recursive: true, force: true });
				rmSync(join(this.options.controlDir, channelId), { recursive: true, force: true });
			}
			return deleted;
		} finally {
			await lease.release().catch(() => {});
		}
	}

	abortAll(): void {
		for (const set of this.activeAborts.values()) {
			for (const controller of set) {
				controller.abort();
			}
		}
	}

	private syncContextAfterInterruptedReconcile(item: ReconciledInterruptedSession): void {
		const channelDir = join(this.options.workingDir, httpChannelIdForSession(item.sessionId));
		mkdirSync(channelDir, { recursive: true });
		const contextFile = join(channelDir, "context.jsonl");
		const sessionManager = SessionManager.open(contextFile, channelDir);
		const loaded = sessionManager.buildSessionContext();
		const last = loaded.messages[loaded.messages.length - 1];
		// 首轮在助手消息到来前崩溃时 SessionManager 尚未建文件，需补齐 user + interrupted assistant 才能触发落盘。
		if (loaded.messages.length === 0) {
			const parsedTime = Date.parse(item.userCreatedAt);
			sessionManager.appendMessage({
				role: "user",
				content: item.userContent,
				timestamp: Number.isFinite(parsedTime) ? parsedTime : Date.now(),
			});
		}
		if (loaded.messages.length === 0 || last?.role === "user") {
			sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: INTERRUPTED_MESSAGE_CONTENT }],
				api: "lightclaw-recovery",
				provider: "system",
				model: "recovery",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "aborted",
				errorMessage: "interrupted by unexpected process exit",
				timestamp: Date.now(),
			});
		}
	}

	/**
	 * 启动崩溃核对：为残留的悬空 user 消息补写 stop_reason="interrupted" 助手记录，
	 * 并同步对齐通道 context.jsonl；分布式锁模式下按会话非阻塞抢锁后逐个核对，跳过他实例运行中的会话。
	 */
	async reconcileInterruptedSessions(): Promise<ReconciledInterruptedSession[]> {
		if (!this.sessionLock.distributed) {
			const reconciled = await this.options.repository.reconcileInterruptedSessions();
			for (const item of reconciled) {
				this.syncContextAfterInterruptedReconcile(item);
			}
			return reconciled;
		}

		const candidates = await this.options.repository.listInterruptedSessionCandidates();
		const reconciled: ReconciledInterruptedSession[] = [];
		for (const candidate of candidates) {
			let lease: SessionLockLease | undefined;
			try {
				lease = await this.sessionLock.tryAcquire({ sessionId: candidate.sessionId });
			} catch {
				lease = undefined;
			}
			if (!lease) continue;
			try {
				const item = await this.options.repository.reconcileInterruptedSessionById(
					candidate.sessionId,
					candidate.userId,
					lease.fencingToken,
				);
				if (item) {
					this.syncContextAfterInterruptedReconcile(item);
					reconciled.push(item);
				}
			} finally {
				await lease.release().catch(() => {});
			}
		}
		await this.options.repository.purgeExpiredAndStaleIdempotencyKeys();
		return reconciled;
	}
}
