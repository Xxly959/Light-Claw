import type { LightClawConfig } from "./config.js";
import type {
	RunApprovalItem,
	RunCardPhase,
	RunCardView,
	RunGoalActionView,
	RunToolTraceItem,
	RunUsageFooter,
} from "./feishu-cards.js";
import { fitPlatformText } from "./platform-text.js";
import { OperationTimeoutError, withTimeout } from "./timeouts.js";
import type { ChatContext, ChatEvent, ChatTransport } from "./transport.js";

export interface CreateRuntimeChatContextOptions {
	event: ChatEvent;
	transport: ChatTransport;
	config: LightClawConfig;
	isEvent?: boolean;
	trackPlatformRequest<T>(operation: () => Promise<T>): Promise<T>;
}

export function createRuntimeChatContext(options: CreateRuntimeChatContextOptions): ChatContext {
	const { event, transport, config, isEvent, trackPlatformRequest } = options;
	let messageId: string | null = null;
	const threadMessageIds: string[] = [];
	let accumulatedText = "";
	let isWorking = true;
	let updatePromise = Promise.resolve();
	const eventFilename = isEvent ? event.text.match(/^\[EVENT:([^:]+):/)?.[1] : undefined;
	const user = transport.getUser(event.user);
	let expired: OperationTimeoutError | undefined;
	const useRunCards = Boolean(transport.postRunCard && transport.patchRunCard);
	const minPatchIntervalMs = config.feishuCardPatchIntervalMs ?? 800;
	let lastPatchedAt = 0;
	let statusHint: string | undefined = eventFilename ? `开始执行事件：${eventFilename}` : "正在思考并准备执行...";
	let errorDetail: string | undefined;
	let terminalPhase: RunCardPhase | undefined;
	const toolSteps = new Map<string, RunToolTraceItem>();
	const pendingApprovals: RunApprovalItem[] = [];
	let goalOutcome: RunGoalActionView | undefined;
	let usageFooter: RunUsageFooter | undefined;

	const send = async <T>(operation: () => Promise<T>): Promise<T> => {
		if (expired) throw expired;
		try {
			return await withTimeout(
				() => trackPlatformRequest(operation),
				config.platformTimeoutMs ?? 30_000,
				"chat request",
			);
		} catch (error) {
			if (error instanceof OperationTimeoutError) expired = error;
			throw error;
		}
	};

	const serialize = (operation: () => Promise<void>): Promise<void> => {
		const next = () => {
			if (expired) throw expired;
			return operation();
		};
		updatePromise = updatePromise.then(next, next);
		return updatePromise;
	};
	const fit = (text: string): string => fitPlatformText(text, transport.kind);

	const buildCardView = (): RunCardView => {
		const phase: RunCardPhase = isWorking
			? "running"
			: (terminalPhase ??
				(pendingApprovals.length > 0
					? "approval_required"
					: goalOutcome?.status === "awaiting_confirmation"
						? "awaiting_confirmation"
						: goalOutcome?.status === "paused"
							? "paused"
							: errorDetail
								? "error"
								: "completed"));
		return {
			phase,
			subtitle: eventFilename ? `事件: ${eventFilename}` : undefined,
			answerText: accumulatedText,
			statusHint,
			errorDetail,
			tools: [...toolSteps.values()],
			approvals: pendingApprovals,
			goal: goalOutcome,
			usage: usageFooter,
		};
	};

	const syncRunCard = async (force: boolean): Promise<void> => {
		const now = Date.now();
		if (!messageId) {
			messageId = await send(() => transport.postRunCard!(event.channel, buildCardView()));
			lastPatchedAt = now;
			return;
		}
		if (!force && now - lastPatchedAt < minPatchIntervalMs) return;
		await send(() => transport.patchRunCard!(event.channel, messageId!, buildCardView()));
		lastPatchedAt = now;
	};

	return {
		message: {
			text: event.text,
			rawText: event.text,
			user: event.user,
			userName: user?.userName,
			channel: event.channel,
			ts: event.ts,
			attachments: (event.attachments ?? []).map(({ local }) => ({ local })),
		},
		channelName: transport.getChannel(event.channel)?.name,
		channels: transport.getAllChannels(),
		users: transport.getAllUsers(),
		respond: (text, shouldLog = true) =>
			serialize(async () => {
				if (useRunCards) {
					if (shouldLog) {
						accumulatedText = fit(accumulatedText ? `${accumulatedText}\n${text}` : text);
						await syncRunCard(false);
						if (messageId) transport.logBotResponse(event.channel, text, messageId);
					} else {
						statusHint = text.replace(/^_+|_+$/g, "").trim();
						await syncRunCard(false);
					}
					return;
				}
				accumulatedText = fit(accumulatedText ? `${accumulatedText}\n${text}` : text);
				const displayText = isWorking ? `${accumulatedText} ...` : accumulatedText;
				if (messageId) await send(() => transport.updateMessage(event.channel, messageId!, displayText));
				else messageId = await send(() => transport.postMessage(event.channel, displayText));
				if (shouldLog) transport.logBotResponse(event.channel, text, messageId);
			}),
		replaceMessage: (text) =>
			serialize(async () => {
				accumulatedText = fit(text);
				if (useRunCards) {
					statusHint = undefined;
					await syncRunCard(!isWorking || terminalPhase === "error");
					return;
				}
				const displayText = isWorking ? `${accumulatedText} ...` : accumulatedText;
				if (messageId) await send(() => transport.updateMessage(event.channel, messageId!, displayText));
				else messageId = await send(() => transport.postMessage(event.channel, displayText));
			}),
		respondInThread: (text) =>
			serialize(async () => {
				if (!messageId) return;
				threadMessageIds.push(await send(() => transport.postInThread(event.channel, messageId!, fit(text))));
			}),
		setTyping: (typing) =>
			serialize(async () => {
				if (!typing || messageId) return;
				if (useRunCards) {
					await syncRunCard(true);
					return;
				}
				accumulatedText = eventFilename ? `开始执行事件：${eventFilename}` : "正在思考";
				messageId = await send(() => transport.postMessage(event.channel, `${accumulatedText} ...`));
			}),
		uploadFile: (filePath, title) => send(() => transport.uploadFile(event.channel, filePath, title)),
		setWorking: (working) =>
			serialize(async () => {
				isWorking = working;
				if (useRunCards) {
					if (!working) statusHint = undefined;
					if (messageId) await syncRunCard(true);
					return;
				}
				if (messageId)
					await send(() =>
						transport.updateMessage(event.channel, messageId!, `${accumulatedText}${working ? " ..." : ""}`),
					);
			}),
		deleteMessage: () =>
			serialize(async () => {
				for (const id of threadMessageIds.reverse()) {
					try {
						await send(() => transport.deleteMessage(event.channel, id));
					} catch {}
				}
				if (messageId) await send(() => transport.deleteMessage(event.channel, messageId!));
				messageId = null;
			}),
		...(useRunCards
			? {
					recordToolStep: (step: RunToolTraceItem) =>
						serialize(async () => {
							toolSteps.set(step.id, step);
							if (step.status === "running") {
								statusHint = `正在调用工具：${step.label || step.toolName}`;
							}
							await syncRunCard(false);
						}),
					recordApprovalRequired: (approval: RunApprovalItem) =>
						serialize(async () => {
							if (!pendingApprovals.some((item) => item.ticketId === approval.ticketId)) {
								pendingApprovals.push(approval);
							}
							terminalPhase = "approval_required";
							await syncRunCard(true);
						}),
					recordUsage: (usage: RunUsageFooter) =>
						serialize(async () => {
							usageFooter = usage;
							if (!isWorking && messageId) await syncRunCard(true);
						}),
					recordGoalOutcome: (goal: RunGoalActionView) => {
						goalOutcome = goal;
						if (goal.status === "awaiting_confirmation") terminalPhase = "awaiting_confirmation";
						else if (goal.status === "paused") terminalPhase = "paused";
						else if (goal.status === "completed") terminalPhase = "completed";
					},
					recordErrorDetail: (detail: string) => {
						errorDetail = detail;
						terminalPhase = "error";
					},
				}
			: {}),
	};
}
