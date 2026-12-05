import type { DurableInbox } from "./durable-inbox.js";
import type {
	RunApprovalItem,
	RunCardView,
	RunGoalActionView,
	RunToolTraceItem,
	RunUsageFooter,
} from "./feishu-cards.js";
import type { GoalState } from "./goals/types.js";
import type { ApprovalTicket } from "./policy/approvals.js";
import type { PromptRewriteResult } from "./prompt-rewrite.js";
import type { Attachment } from "./store.js";

export type ChatEventOrigin = "platform" | "scheduled" | "recovery" | "continuation";

export interface ChatEvent {
	origin: ChatEventOrigin;
	type: "mention" | "dm";
	channel: string;
	ts: string;
	user: string;
	text: string;
	files?: Array<{ name?: string; url_private_download?: string; url_private?: string }>;
	attachments?: Attachment[];
	promptEntry?: { id: string; messageId: string };
	promptSubmission?: { draftId: string; messageId: string; input: string; optimize: boolean };
	promptConfirmation?: { draftId: string; messageId: string; input: string };
	originalPrompt?: string;
	resources?: Array<{ kind: "file" | "image"; key: string; name: string }>;
}

export type ChatActor = Pick<ChatEvent, "user" | "origin">;

export interface ChatUser {
	id: string;
	userName: string;
	displayName: string;
}

export interface ChatChannel {
	id: string;
	name: string;
}

export interface ChatTransport {
	readonly kind: "feishu" | "slack" | "http";
	readonly inbox?: DurableInbox;
	readonly queueWaitMs?: number;
	readonly queueCapacity?: number;
	readonly durableAdmission?: boolean;
	connectionStatus?(): "connecting" | "connected" | "reconnecting" | "disconnected" | "unknown";
	stop?(): Promise<void>;
	drain?(): Promise<void>;
	start(): Promise<void>;
	prepareEvent?(event: ChatEvent): Promise<ChatEvent>;
	getUser(userId: string): ChatUser | undefined;
	getChannel(channelId: string): ChatChannel | undefined;
	getAllUsers(): ChatUser[];
	getAllChannels(): ChatChannel[];
	postPromptEntryCard?(channel: string, entryId: string): Promise<string>;
	postPromptComposerCard?(channel: string, draftId: string, initialInput: string): Promise<string>;
	showPromptPreviewCard?(
		channel: string,
		messageId: string,
		draftId: string,
		input: string,
		originalInput?: string,
		details?: PromptRewriteResult,
	): Promise<void>;
	closePromptComposerCard?(
		channel: string,
		messageId: string,
		state: "submitted" | "failed",
		reason?: string,
	): Promise<void>;
	postRunCard?(channel: string, view: RunCardView): Promise<string>;
	patchRunCard?(channel: string, messageId: string, view: RunCardView): Promise<void>;
	postGoalCard?(channel: string, goal: GoalState | undefined, message?: string): Promise<string>;
	postApprovalCard?(channel: string, tickets: readonly ApprovalTicket[], summaryText: string): Promise<string>;
	postMessage(channel: string, text: string): Promise<string>;
	updateMessage(channel: string, messageId: string, text: string): Promise<void>;
	deleteMessage(channel: string, messageId: string): Promise<void>;
	postInThread(channel: string, rootMessageId: string, text: string): Promise<string>;
	/** filePath is relative to this channel; the transport authorizes the host read. */
	uploadFile(channel: string, filePath: string, title?: string): Promise<void>;
	logBotResponse(channel: string, text: string, messageId: string): void;
	enqueueEvent(event: ChatEvent): boolean;
	enqueueAccepted?(event: ChatEvent, isEvent: boolean): boolean;
}

export interface ChatContext {
	message: {
		text: string;
		rawText: string;
		user: string;
		userName?: string;
		channel: string;
		ts: string;
		attachments: Array<{ local: string }>;
	};
	channelName?: string;
	channels: ChatChannel[];
	users: ChatUser[];
	respond(text: string, shouldLog?: boolean): Promise<void>;
	replaceMessage(text: string): Promise<void>;
	respondInThread(text: string): Promise<void>;
	setTyping(isTyping: boolean): Promise<void>;
	/** filePath is channel-relative, never an arbitrary host path. */
	uploadFile(filePath: string, title?: string): Promise<void>;
	setWorking(working: boolean): Promise<void>;
	deleteMessage(): Promise<void>;
	recordToolStep?(step: RunToolTraceItem): Promise<void>;
	recordApprovalRequired?(approval: RunApprovalItem): Promise<void>;
	recordUsage?(usage: RunUsageFooter): Promise<void>;
	recordGoalOutcome?(goal: RunGoalActionView): void;
	recordErrorDetail?(detail: string): void;
	onTextDelta?(delta: string): void;
}

export interface ChatHandler {
	isRunning(channelId: string): boolean;
	handleQueueFailure(event: ChatEvent, transport: ChatTransport, reason: "full" | "expired"): Promise<void>;
	handleEvent(event: ChatEvent, transport: ChatTransport, isEvent?: boolean): Promise<void>;
	handleStop(channelId: string, transport: ChatTransport, actor: ChatActor): Promise<void>;
}

export function isImmediateGoalControl(event: ChatEvent): boolean {
	return (
		event.origin === "platform" &&
		Boolean(event.user.trim()) &&
		/^\/goal\s+(pause|cancel)\s*$/.test(event.text.trim())
	);
}

export function isRecoveryControl(event: ChatEvent): boolean {
	return event.origin === "platform" && Boolean(event.user.trim()) && /^\/recover(?:\s|$)/.test(event.text.trim());
}
