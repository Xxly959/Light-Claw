import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@mariozechner/pi-ai";
import { type FauxProviderRegistration, fauxAssistantMessage } from "@mariozechner/pi-ai";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import {
	type AgentRunner,
	type AgentRunnerOverrides,
	type AgentRunResult,
	releaseRunner,
	resolveModelRef,
} from "../agent.js";
import type { GlobalRunScheduler, SchedulerLease } from "../concurrency/scheduler.js";
import type { LightClawConfig } from "../config.js";
import type { GoalStore } from "../goals/store.js";
import * as log from "../log.js";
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
	isTerminalRunStatus,
	type MessageRecord,
	type ReconciledInterruptedSession,
	type ReleaseIdempotencyInput,
	type RenewIdempotencyLeaseInput,
	type SessionRecord,
	type SessionRepository,
	type SessionRunEventRecord,
	type SessionRunEventType,
	type SessionRunRecord,
	type SessionRunStatus,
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
			id?: number;
			event: "start";
			data: {
				request_id: string;
				session_id: string;
				run_id?: string;
				user_message: MessageDto;
			};
	  }
	| {
			id?: number;
			event: "delta";
			data: {
				text: string;
			};
	  }
	| {
			id?: number;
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
			id?: number;
			event: "done";
			data: {
				session_id: string;
				run_id?: string;
				user_message: MessageDto;
				assistant_message: MessageDto;
			};
	  }
	| {
			id?: number;
			event: "error";
			data: {
				code: string;
				message: string;
				stop_reason: string;
				assistant_message?: MessageDto;
			};
	  };

export interface RunDto {
	id: string;
	run_id: string;
	session_id: string;
	user_id: string;
	request_id: string;
	status: SessionRunStatus;
	owner_instance_id: string;
	heartbeat_at: string;
	lease_expires_at: string;
	user_message_seq?: number;
	assistant_message_seq?: number;
	last_event_id: number;
	stop_reason?: string;
	error_code?: string;
	error_message?: string;
	created_at: string;
	started_at?: string;
	completed_at?: string;
	updated_at: string;
}

export interface RunStreamFrame {
	id: number;
	event: SessionStreamEvent["event"];
	data: SessionStreamEvent["data"];
}

export interface CreateSessionRunRequest {
	userId: string;
	sessionId: string;
	content: string;
	requestId: string;
}

export interface SubscribeRunEventsInput {
	userId: string;
	runId: string;
	afterEventId: number;
	signal?: AbortSignal;
	onFrame: (frame: RunStreamFrame) => void;
}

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
	run_id?: string;
	user_message: MessageDto;
	assistant_message: MessageDto;
}

export interface HttpSessionServiceOptions {
	config: LightClawConfig;
	instanceId?: string;
	workingDir: string;
	controlDir: string;
	repository: SessionRepository;
	scheduler: GlobalRunScheduler;
	getOrCreateRunner(
		channelId: string,
		sessionModel?: Model<Api>,
	): {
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

export function toRunDto(record: SessionRunRecord): RunDto {
	return {
		id: record.id,
		run_id: record.id,
		session_id: record.sessionId,
		user_id: record.userId,
		request_id: record.requestId,
		status: record.status,
		owner_instance_id: record.ownerInstanceId,
		heartbeat_at: record.heartbeatAt,
		lease_expires_at: record.leaseExpiresAt,
		...(record.userMessageSeq !== undefined ? { user_message_seq: record.userMessageSeq } : {}),
		...(record.assistantMessageSeq !== undefined ? { assistant_message_seq: record.assistantMessageSeq } : {}),
		last_event_id: record.lastEventId,
		...(record.stopReason !== undefined ? { stop_reason: record.stopReason } : {}),
		...(record.errorCode !== undefined ? { error_code: record.errorCode } : {}),
		...(record.errorMessage !== undefined ? { error_message: record.errorMessage } : {}),
		created_at: record.createdAt,
		...(record.startedAt !== undefined ? { started_at: record.startedAt } : {}),
		...(record.completedAt !== undefined ? { completed_at: record.completedAt } : {}),
		updated_at: record.updatedAt,
	};
}

function toRunStreamFrame(record: SessionRunEventRecord): RunStreamFrame {
	let parsedData: SessionStreamEvent["data"];
	try {
		parsedData = JSON.parse(record.payloadJson) as SessionStreamEvent["data"];
	} catch {
		parsedData = {
			code: "INTERNAL_ERROR",
			message: "运行事件载荷解析失败",
			stop_reason: "error",
		};
	}
	return {
		id: record.eventId,
		event: record.eventType,
		data: parsedData,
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

interface ActiveRunHandle {
	runId: string;
	sessionId: string;
	abortController: AbortController;
	subscribers: Set<(frame: RunStreamFrame) => void>;
	done: Promise<void>;
}

export class RunEventPersister {
	private pendingDelta = "";
	private flushTimer: NodeJS.Timeout | undefined;
	private writeChain: Promise<void> = Promise.resolve();
	private persistErrors = 0;
	private lastPersistError: unknown;

	constructor(
		private readonly runId: string,
		private readonly repository: SessionRepository,
		private readonly flushMs: number,
		private readonly flushChars: number,
		private readonly onPersisted: (frame: RunStreamFrame) => void,
		private readonly onError?: (error: unknown, eventType: SessionRunEventType) => void,
	) {}

	get errorCount(): number {
		return this.persistErrors;
	}

	get lastError(): unknown {
		return this.lastPersistError;
	}

	pushDelta(chunk: string): void {
		if (!chunk) return;
		this.pendingDelta += chunk;
		if (this.pendingDelta.length >= this.flushChars) {
			this.clearTimer();
			this.flushDeltaBuffer();
			return;
		}
		if (!this.flushTimer) {
			this.flushTimer = setTimeout(() => {
				this.flushTimer = undefined;
				this.flushDeltaBuffer();
			}, this.flushMs);
			this.flushTimer.unref();
		}
	}

	emit(eventType: SessionRunEventType, data: SessionStreamEvent["data"]): void {
		this.clearTimer();
		if (eventType !== "delta") {
			this.flushDeltaBuffer();
		}
		this.enqueuePersist(eventType, data);
	}

	async flush(): Promise<void> {
		this.clearTimer();
		this.flushDeltaBuffer();
		await this.writeChain;
	}

	private clearTimer(): void {
		if (this.flushTimer) {
			clearTimeout(this.flushTimer);
			this.flushTimer = undefined;
		}
	}

	private flushDeltaBuffer(): void {
		if (!this.pendingDelta) return;
		const text = this.pendingDelta;
		this.pendingDelta = "";
		this.enqueuePersist("delta", { text });
	}

	private enqueuePersist(eventType: SessionRunEventType, data: SessionStreamEvent["data"]): void {
		const payloadJson = JSON.stringify(data);
		this.writeChain = this.writeChain.then(async () => {
			try {
				const saved = await this.repository.appendRunEvent({
					runId: this.runId,
					eventType,
					payloadJson,
				});
				this.onPersisted({
					id: saved.eventId,
					event: eventType,
					data,
				});
			} catch (error) {
				this.persistErrors += 1;
				this.lastPersistError = error;
				this.onError?.(error, eventType);
			}
		});
	}
}

export class HttpSessionService {
	private readonly sessionLock: SessionLockProvider;
	private readonly releaseRunnerFn: (channelDir: string) => void;
	private readonly ownerInstanceId: string;
	private readonly lastSessionFencingTokens = new Map<string, number>();
	private readonly activeAborts = new Map<string, Set<AbortController>>();
	private readonly activeRuns = new Map<string, ActiveRunHandle>();
	private readonly activeRunPromises = new Set<Promise<void>>();
	private lastIdempotencyPurgeAt = 0;
	private inFlightFauxRuns = 0;

	constructor(private readonly options: HttpSessionServiceOptions) {
		this.sessionLock =
			options.sessionLock ?? new InMemorySessionLock({ waitTimeoutMs: options.config.sessionLockWaitMs });
		this.releaseRunnerFn = options.releaseRunner ?? releaseRunner;
		this.ownerInstanceId = options.instanceId?.trim() || options.config.instanceId?.trim() || `http-${process.pid}`;
	}

	get idempotencyTtlMs(): number {
		return this.options.config.idempotencyTtlMs ?? 86_400_000;
	}

	get idempotencyLeaseMs(): number {
		return this.options.config.idempotencyLeaseMs ?? 60_000;
	}

	get runLeaseMs(): number {
		return this.options.config.runLeaseMs ?? 30_000;
	}

	get runDeltaFlushMs(): number {
		return this.options.config.runDeltaFlushMs ?? 100;
	}

	get runDeltaFlushChars(): number {
		return this.options.config.runDeltaFlushChars ?? 32;
	}

	get runPollIntervalMs(): number {
		return this.options.config.runPollIntervalMs ?? 200;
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

	private getFixedModel(): Model<Api> | undefined {
		if (this.options.modelOverride) return this.options.modelOverride;
		if (this.options.config.llmMode === "mock" && this.options.fauxProvider) {
			return this.options.fauxProvider.getModel();
		}
		return undefined;
	}

	async createSession(
		userId: string,
		input: { title?: string; model_provider?: string; model_id?: string },
	): Promise<SessionDto> {
		const fixedModel = this.getFixedModel();
		const hasOverride = input.model_provider !== undefined || input.model_id !== undefined;
		let modelProvider: string;
		let modelId: string;

		if (fixedModel) {
			modelProvider = input.model_provider ?? fixedModel.provider;
			modelId = input.model_id ?? fixedModel.id;
			if (hasOverride && (modelProvider !== fixedModel.provider || modelId !== fixedModel.id)) {
				throw new HttpApiError(
					400,
					"INVALID_ARGUMENT",
					`当前运行模式固定使用模型 ${fixedModel.provider}/${fixedModel.id}，不支持覆写为 ${modelProvider}/${modelId}`,
				);
			}
		} else {
			modelProvider = input.model_provider ?? this.options.config.modelProvider;
			modelId = input.model_id ?? this.options.config.modelId;
			if (hasOverride) {
				try {
					resolveModelRef(
						modelProvider,
						modelId,
						this.options.config.openaiBaseUrl,
						this.options.config.modelsFile,
					);
				} catch (error) {
					throw new HttpApiError(400, "INVALID_ARGUMENT", error instanceof Error ? error.message : String(error));
				}
			}
		}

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
		const runRecord = await this.options.repository.createRun({
			sessionId: input.sessionId,
			userId: input.userId,
			requestId: input.requestId,
			inputContent: input.content,
			ownerInstanceId: this.ownerInstanceId,
			leaseTtlMs: this.runLeaseMs,
		});
		return await this.executeRun(runRecord, existing.lastFencingToken, {
			signal: input.signal,
			onEvent: input.onEvent,
			onBeforeDone: input.onBeforeDone,
		});
	}

	async createRun(input: CreateSessionRunRequest): Promise<RunDto> {
		const existing = await this.options.repository.getSessionForUser(input.sessionId, input.userId);
		if (!existing) {
			throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话不存在或无权访问");
		}
		const runRecord = await this.options.repository.createRun({
			sessionId: input.sessionId,
			userId: input.userId,
			requestId: input.requestId,
			inputContent: input.content,
			ownerInstanceId: this.ownerInstanceId,
			leaseTtlMs: this.runLeaseMs,
		});
		const bgPromise = this.executeRun(runRecord, existing.lastFencingToken, {}).then(
			() => undefined,
			() => undefined,
		);
		this.activeRunPromises.add(bgPromise);
		void bgPromise.finally(() => {
			this.activeRunPromises.delete(bgPromise);
		});
		return toRunDto(runRecord);
	}

	async getRun(userId: string, runId: string): Promise<RunDto> {
		const run = await this.options.repository.getRunForUser(runId, userId);
		if (!run) {
			throw new HttpApiError(404, "RUN_NOT_FOUND", "任务不存在或无权访问");
		}
		if (!isTerminalRunStatus(run.status) && !this.activeRuns.has(run.id)) {
			const leaseMs = Date.parse(run.leaseExpiresAt);
			if (Number.isFinite(leaseMs) && leaseMs <= Date.now()) {
				const interrupted = await this.options.repository.markRunInterruptedIfLeaseExpired(run.id);
				if (interrupted) {
					await this.reconcileSingleSessionIfDangling(interrupted.sessionId, interrupted.userId);
					return toRunDto(interrupted);
				}
				const refreshed = await this.options.repository.getRunForUser(runId, userId);
				if (refreshed) return toRunDto(refreshed);
			}
		}
		return toRunDto(run);
	}

	async subscribeRunEvents(input: SubscribeRunEventsInput): Promise<void> {
		const initialRun = await this.getRun(input.userId, input.runId);
		let cursorEventId = Math.max(0, input.afterEventId);
		let terminalSeen = false;

		const emitFrame = (frame: RunStreamFrame): void => {
			if (frame.id <= cursorEventId) return;
			cursorEventId = frame.id;
			input.onFrame(frame);
			if (frame.event === "done" || frame.event === "error") {
				terminalSeen = true;
			}
		};

		const drainDb = async (): Promise<void> => {
			while (!input.signal?.aborted) {
				const batch = await this.options.repository.listRunEvents(input.runId, cursorEventId, 200);
				for (const row of batch) {
					emitFrame(toRunStreamFrame(row));
				}
				if (batch.length < 200) break;
			}
		};

		const activeHandle = this.activeRuns.get(input.runId);
		if (activeHandle && !isTerminalRunStatus(initialRun.status)) {
			let liveReady = false;
			const buffered: RunStreamFrame[] = [];
			let notifyTerminal: (() => void) | undefined;
			const subscriber = (frame: RunStreamFrame) => {
				if (liveReady) {
					emitFrame(frame);
					if (terminalSeen) notifyTerminal?.();
				} else {
					buffered.push(frame);
				}
			};
			activeHandle.subscribers.add(subscriber);
			try {
				await drainDb();
				for (const frame of buffered) {
					emitFrame(frame);
				}
				liveReady = true;
				if (!terminalSeen && !input.signal?.aborted) {
					await new Promise<void>((resolve) => {
						let settled = false;
						const finish = () => {
							if (settled) return;
							settled = true;
							input.signal?.removeEventListener("abort", finish);
							resolve();
						};
						notifyTerminal = finish;
						input.signal?.addEventListener("abort", finish, { once: true });
						void activeHandle.done.then(finish, finish);
						if (terminalSeen || input.signal?.aborted) finish();
					});
					await drainDb();
				}
				return;
			} finally {
				activeHandle.subscribers.delete(subscriber);
			}
		}

		// 跨实例订阅或已落盘运行：通过递增 event_id 游标轮询数据库补发并衔接至终态。
		while (!input.signal?.aborted) {
			await drainDb();
			if (terminalSeen) return;
			const current = await this.getRun(input.userId, input.runId);
			if (isTerminalRunStatus(current.status)) {
				await drainDb();
				return;
			}
			await sleepWithAbort(this.runPollIntervalMs, input.signal);
		}
	}

	private async reconcileSingleSessionIfDangling(sessionId: string, userId: string): Promise<void> {
		if (!this.sessionLock.distributed) {
			const item = await this.options.repository.reconcileInterruptedSessionById(sessionId, userId);
			if (item) this.syncContextAfterInterruptedReconcile(item);
			return;
		}
		let lease: SessionLockLease | undefined;
		try {
			lease = await this.sessionLock.tryAcquire({ sessionId });
		} catch {
			lease = undefined;
		}
		if (!lease) return;
		try {
			const item = await this.options.repository.reconcileInterruptedSessionById(
				sessionId,
				userId,
				lease.fencingToken,
			);
			if (item) this.syncContextAfterInterruptedReconcile(item);
		} finally {
			await lease.release().catch(() => {});
		}
	}

	private async executeRun(
		runRecord: SessionRunRecord,
		initialMinFencingToken: number,
		execOpts: {
			signal?: AbortSignal;
			onEvent?: (event: SessionStreamEvent) => void;
			onBeforeDone?: (result: SendSessionMessageResult) => Promise<void> | void;
		},
	): Promise<SendSessionMessageResult> {
		const abortController = new AbortController();
		const onExternalAbort = () => abortController.abort();
		if (execOpts.signal) {
			if (execOpts.signal.aborted) {
				abortController.abort();
			} else {
				execOpts.signal.addEventListener("abort", onExternalAbort, { once: true });
			}
		}
		const unregisterAbort = this.registerAbort(runRecord.sessionId, abortController);
		let resolveHandleDone!: () => void;
		const handleDone = new Promise<void>((resolve) => {
			resolveHandleDone = resolve;
		});
		const activeHandle: ActiveRunHandle = {
			runId: runRecord.id,
			sessionId: runRecord.sessionId,
			abortController,
			subscribers: new Set(),
			done: handleDone,
		};
		this.activeRuns.set(runRecord.id, activeHandle);

		const persister = new RunEventPersister(
			runRecord.id,
			this.options.repository,
			this.runDeltaFlushMs,
			this.runDeltaFlushChars,
			(frame) => {
				try {
					execOpts.onEvent?.({
						id: frame.id,
						event: frame.event,
						data: frame.data,
					} as SessionStreamEvent);
				} catch {}
				for (const sub of activeHandle.subscribers) {
					try {
						sub(frame);
					} catch {}
				}
			},
			(error, eventType) => {
				log.logWarning(
					`[${httpChannelIdForSession(runRecord.sessionId)}] RunEventPersister(${runRecord.id}) failed on ${eventType}`,
					error instanceof Error ? error.message : String(error),
				);
			},
		);

		let sessionLease: SessionLockLease | undefined;
		let leaseLostError: StaleFencingTokenError | undefined;
		let runLeaseTimer: NodeJS.Timeout | undefined;
		let runCompletedInDb = false;

		const startRunHeartbeat = () => {
			if (runLeaseTimer) return;
			const intervalMs = Math.max(250, Math.floor(this.runLeaseMs / 3));
			runLeaseTimer = setInterval(() => {
				if (runCompletedInDb) return;
				void this.options.repository
					.renewRunLease({
						runId: runRecord.id,
						ownerInstanceId: this.ownerInstanceId,
						leaseExpiresAt: new Date(Date.now() + this.runLeaseMs),
					})
					.catch(() => {});
			}, intervalMs);
			runLeaseTimer.unref();
		};

		const finalizeRunFailure = async (params: {
			status: "failed" | "aborted";
			stopReason: string;
			errorCode: string;
			errorMessage: string;
			assistantMessageSeq?: number;
			assistantDto?: MessageDto;
		}): Promise<void> => {
			if (!runCompletedInDb) {
				runCompletedInDb = true;
				await this.options.repository
					.completeRun({
						runId: runRecord.id,
						ownerInstanceId: this.ownerInstanceId,
						status: params.status,
						assistantMessageSeq: params.assistantMessageSeq,
						stopReason: params.stopReason,
						errorCode: params.errorCode,
						errorMessage: params.errorMessage,
					})
					.catch(() => {});
			}
			persister.emit("error", {
				code: params.errorCode,
				message: params.errorMessage,
				stop_reason: params.stopReason,
				...(params.assistantDto ? { assistant_message: params.assistantDto } : {}),
			});
			await persister.flush().catch(() => {});
		};

		startRunHeartbeat();

		try {
			try {
				sessionLease = await this.sessionLock.acquire({
					sessionId: runRecord.sessionId,
					signal: abortController.signal,
					minFencingToken: initialMinFencingToken,
					onLeaseLost: () => {
						const token = sessionLease?.fencingToken ?? 0;
						leaseLostError = new StaleFencingTokenError(runRecord.sessionId, token, token + 1);
						abortController.abort();
					},
				});
			} catch (error) {
				if (error instanceof SessionLockAbortedError) {
					await finalizeRunFailure({
						status: "aborted",
						stopReason: "aborted",
						errorCode: "CONFLICT",
						errorMessage: "请求已在排队期间取消",
					});
					throw new HttpApiError(409, "CONFLICT", "请求已在排队期间取消", { streamed_error_emitted: true });
				}
				const errCode =
					error instanceof HttpApiError
						? error.code
						: error instanceof Error && error.name === "SessionLockTimeoutError"
							? "CONFLICT"
							: "UPSTREAM_UNAVAILABLE";
				const errMsg = error instanceof Error ? error.message : String(error);
				await finalizeRunFailure({
					status: "failed",
					stopReason: "error",
					errorCode: errCode,
					errorMessage: errMsg,
				});
				throw error;
			}

			if (abortController.signal.aborted) {
				await finalizeRunFailure({
					status: "aborted",
					stopReason: "aborted",
					errorCode: "CONFLICT",
					errorMessage: "请求已在排队期间取消",
				});
				throw new HttpApiError(409, "CONFLICT", "请求已在排队期间取消", { streamed_error_emitted: true });
			}

			const freshSession = await this.options.repository.getSessionForUser(runRecord.sessionId, runRecord.userId);
			if (!freshSession) {
				runCompletedInDb = true;
				throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话不存在或无权访问");
			}

			// 跨实例缓存一致性：对比本地上次持锁 fencing token 与数据库状态；
			// 若发现已被其他实例推进（或开启 disableRunnerCache），先驱逐本地 runner 再从共享 context.jsonl 重载。
			const localToken = this.lastSessionFencingTokens.get(runRecord.sessionId);
			const runnerStale =
				this.options.config.disableRunnerCache === true ||
				(localToken !== undefined &&
					(freshSession.lastFencingToken !== localToken ||
						(sessionLease.fencingToken !== undefined && sessionLease.fencingToken > localToken + 1)));
			if (runnerStale) {
				this.evictLocalRunner(runRecord.sessionId);
			}

			await sessionLease.assertValid();

			// 1. 推理前先将用户消息落库（与 channel context.jsonl 双写各司其职）
			const userMessage = await this.options.repository.appendMessage({
				sessionId: runRecord.sessionId,
				userId: runRecord.userId,
				role: "user",
				content: runRecord.inputContent,
				requestId: runRecord.requestId,
				modelId: freshSession.modelId || undefined,
				fencingToken: sessionLease.fencingToken,
			});
			if (!userMessage) {
				runCompletedInDb = true;
				throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话不存在或无权访问");
			}
			const userDto = toMessageDto(userMessage);
			await this.options.repository.markRunRunning({
				runId: runRecord.id,
				ownerInstanceId: this.ownerInstanceId,
				userMessageSeq: userMessage.seq,
				leaseExpiresAt: new Date(Date.now() + this.runLeaseMs),
			});
			persister.emit("start", {
				request_id: runRecord.requestId,
				session_id: runRecord.sessionId,
				run_id: runRecord.id,
				user_message: userDto,
			});
			await persister.flush();

			// 2. 申请全局并发准入并执行 Agent 推理
			let leasePermit: SchedulerLease | undefined;
			let streamedText = "";
			let fallbackText = "";
			let runResult: AgentRunResult | undefined;
			let caughtError: unknown;
			const channelId = httpChannelIdForSession(runRecord.sessionId);

			try {
				leasePermit = await this.options.scheduler.acquire({
					channelId,
					signal: abortController.signal,
				});
				await sessionLease.assertValid();
				const fixedModel = this.getFixedModel();
				let sessionModel: Model<Api> | undefined;
				if (
					!fixedModel &&
					freshSession.modelProvider &&
					freshSession.modelId &&
					(freshSession.modelProvider !== this.options.config.modelProvider ||
						freshSession.modelId !== this.options.config.modelId)
				) {
					try {
						sessionModel = resolveModelRef(
							freshSession.modelProvider,
							freshSession.modelId,
							this.options.config.openaiBaseUrl,
							this.options.config.modelsFile,
						);
					} catch (error) {
						throw new HttpApiError(
							400,
							"INVALID_ARGUMENT",
							error instanceof Error ? error.message : String(error),
						);
					}
				}
				const lease = this.options.getOrCreateRunner(channelId, sessionModel);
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
							text: runRecord.inputContent,
							rawText: runRecord.inputContent,
							user: runRecord.userId,
							userName: runRecord.userId,
							channel: channelId,
							ts: runRecord.requestId,
							attachments: [],
						},
						channelName: channelId,
						channels: [{ id: channelId, name: freshSession.title || channelId }],
						users: [{ id: runRecord.userId, userName: runRecord.userId, displayName: runRecord.userId }],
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
							persister.emit("tool", {
								id: step.id,
								tool_name: step.toolName,
								status: step.status,
								duration_ms: step.durationMs,
								detail: step.detail,
							});
						},
						onTextDelta: (delta) => {
							streamedText += delta;
							persister.pushDelta(delta);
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
						this.evictLocalRunner(runRecord.sessionId);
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
								runRecord.sessionId,
								sessionLease.fencingToken ?? 0,
								(sessionLease.fencingToken ?? 0) + 1,
							));
				await finalizeRunFailure({
					status: "aborted",
					stopReason: "aborted",
					errorCode: "CONFLICT",
					errorMessage: tokenErr.message,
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
				sessionId: runRecord.sessionId,
				userId: runRecord.userId,
				role: "assistant",
				content: finalContent,
				requestId: runRecord.requestId,
				modelId: runResult?.modelId || freshSession.modelId || undefined,
				inputTokens: runResult?.inputTokens ?? 0,
				outputTokens: runResult?.outputTokens ?? 0,
				costUsd: runResult?.cost ?? 0,
				stopReason: finalStopReason,
				fencingToken: sessionLease.fencingToken,
			});
			if (!assistantMessage) {
				runCompletedInDb = true;
				throw new HttpApiError(404, "SESSION_NOT_FOUND", "会话已被删除");
			}
			if (sessionLease.fencingToken !== undefined && !this.options.config.disableRunnerCache) {
				this.lastSessionFencingTokens.set(runRecord.sessionId, sessionLease.fencingToken);
			}
			const assistantDto = toMessageDto(assistantMessage);

			if (aborted) {
				await finalizeRunFailure({
					status: "aborted",
					stopReason: "aborted",
					errorCode: "CONFLICT",
					errorMessage: "请求已中断",
					assistantMessageSeq: assistantMessage.seq,
					assistantDto,
				});
				throw new HttpApiError(409, "CONFLICT", "请求已中断", { assistant_message: assistantDto });
			}

			if (errored) {
				const message = errText || "上游模型调用失败";
				await finalizeRunFailure({
					status: "failed",
					stopReason: "error",
					errorCode: "UPSTREAM_UNAVAILABLE",
					errorMessage: message,
					assistantMessageSeq: assistantMessage.seq,
					assistantDto,
				});
				throw new HttpApiError(503, "UPSTREAM_UNAVAILABLE", message, {
					user_message: userDto,
					assistant_message: assistantDto,
				});
			}

			const donePayload: SendSessionMessageResult = {
				session_id: runRecord.sessionId,
				run_id: runRecord.id,
				user_message: userDto,
				assistant_message: assistantDto,
			};
			runCompletedInDb = true;
			await this.options.repository.completeRun({
				runId: runRecord.id,
				ownerInstanceId: this.ownerInstanceId,
				status: "completed",
				assistantMessageSeq: assistantMessage.seq,
				stopReason: finalStopReason,
			});
			await execOpts.onBeforeDone?.(donePayload);
			persister.emit("done", donePayload);
			await persister.flush();
			return donePayload;
		} catch (error) {
			if (error instanceof StaleFencingTokenError && !runCompletedInDb) {
				await finalizeRunFailure({
					status: "aborted",
					stopReason: "aborted",
					errorCode: "CONFLICT",
					errorMessage: error.message,
				});
				throw new HttpApiError(409, "CONFLICT", error.message, {
					reason: "stale_fencing_token",
					streamed_error_emitted: true,
				});
			}
			if (!runCompletedInDb) {
				const message = error instanceof Error ? error.message : String(error);
				const code = error instanceof HttpApiError ? error.code : "INTERNAL_ERROR";
				await finalizeRunFailure({
					status: "failed",
					stopReason: "error",
					errorCode: code,
					errorMessage: message,
				});
			}
			throw error;
		} finally {
			if (runLeaseTimer) clearInterval(runLeaseTimer);
			this.activeRuns.delete(runRecord.id);
			resolveHandleDone();
			await sessionLease?.release().catch(() => {});
			if (execOpts.signal) {
				execOpts.signal.removeEventListener("abort", onExternalAbort);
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

	async drainRuns(): Promise<void> {
		while (this.activeRunPromises.size > 0) {
			await Promise.allSettled([...this.activeRunPromises]);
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
			await this.options.repository.markExpiredRunsInterrupted(new Date(), { includeUnexpired: true });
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
		await this.options.repository.markExpiredRunsInterrupted(new Date(), { includeUnexpired: false });
		await this.options.repository.purgeExpiredAndStaleIdempotencyKeys();
		return reconciled;
	}
}
