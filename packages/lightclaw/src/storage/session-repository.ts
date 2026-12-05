export type MessageRole = "user" | "assistant" | "system" | "tool";

export interface SessionRecord {
	id: string;
	userId: string;
	title: string;
	modelProvider: string;
	modelId: string;
	messageCount: number;
	lastFencingToken: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCostUsd: number;
	createdAt: string;
	updatedAt: string;
}

export interface MessageRecord {
	id: number;
	sessionId: string;
	userId: string;
	seq: number;
	role: MessageRole;
	content: string;
	requestId?: string;
	modelId?: string;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
	stopReason?: string;
	createdAt: string;
}

export interface CursorPage<T> {
	items: T[];
	nextCursor?: string;
	hasMore: boolean;
}

export interface CreateSessionInput {
	id?: string;
	userId: string;
	title?: string;
	modelProvider?: string;
	modelId?: string;
}

export interface AppendMessageInput {
	sessionId: string;
	userId: string;
	role: MessageRole;
	content: string;
	requestId?: string;
	modelId?: string;
	inputTokens?: number;
	outputTokens?: number;
	costUsd?: number;
	stopReason?: string;
	fencingToken?: number;
}

export const INTERRUPTED_MESSAGE_CONTENT = "[interrupted: previous run terminated before completion]";

export interface InterruptedSessionCandidate {
	sessionId: string;
	userId: string;
}

export interface ReconciledInterruptedSession {
	sessionId: string;
	userId: string;
	userSeq: number;
	userContent: string;
	userCreatedAt: string;
	assistantSeq: number;
	requestId?: string;
}

export class StaleFencingTokenError extends Error {
	constructor(
		readonly sessionId: string,
		readonly presentedToken: number,
		readonly currentToken: number,
	) {
		super(`会话 ${sessionId} 写入被拒绝：fencing token 过期（presented=${presentedToken}, current=${currentToken}）`);
		this.name = "StaleFencingTokenError";
	}
}

export interface BeginIdempotencyInput {
	userId: string;
	idempotencyKey: string;
	sessionId: string;
	requestHash: string;
	leaseOwner: string;
	leaseTtlMs: number;
	recordTtlMs: number;
	now?: Date;
}

export type BeginIdempotencyResult =
	| { outcome: "acquired"; takenOver: boolean }
	| { outcome: "replay"; httpStatus: number; responseJson: string }
	| { outcome: "in_progress"; leaseExpiresAt: string }
	| { outcome: "mismatch" };

export interface RenewIdempotencyLeaseInput {
	userId: string;
	idempotencyKey: string;
	leaseOwner: string;
	leaseExpiresAt: Date;
	now?: Date;
}

export interface CompleteIdempotencyInput {
	userId: string;
	idempotencyKey: string;
	leaseOwner: string;
	httpStatus: number;
	responseJson: string;
	expiresAt: Date;
	now?: Date;
}

export interface ReleaseIdempotencyInput {
	userId: string;
	idempotencyKey: string;
	leaseOwner: string;
}

export interface SessionRepositoryHealth {
	driver: "sqlite" | "mysql";
	ok: boolean;
	detail?: Record<string, unknown>;
}

export interface MysqlPoolMetricsSnapshot {
	connectionLimit: number;
	total: number;
	active: number;
	idle: number;
	enqueuedTotal: number;
	acquiredTotal: number;
	releasedTotal: number;
}

export interface SessionRepository {
	readonly driver: "sqlite" | "mysql";
	init(): Promise<void>;
	createSession(input: CreateSessionInput): Promise<SessionRecord>;
	getSessionForUser(sessionId: string, userId: string): Promise<SessionRecord | undefined>;
	listSessionsForUser(
		userId: string,
		options?: { limit?: number; cursor?: string },
	): Promise<CursorPage<SessionRecord>>;
	appendMessage(input: AppendMessageInput): Promise<MessageRecord | undefined>;
	listMessagesForUser(
		sessionId: string,
		userId: string,
		options?: { limit?: number; cursor?: string },
	): Promise<CursorPage<MessageRecord> | undefined>;
	deleteSessionForUser(sessionId: string, userId: string): Promise<boolean>;
	beginIdempotency(input: BeginIdempotencyInput): Promise<BeginIdempotencyResult>;
	renewIdempotencyLease(input: RenewIdempotencyLeaseInput): Promise<boolean>;
	completeIdempotency(input: CompleteIdempotencyInput): Promise<boolean>;
	releaseIdempotency(input: ReleaseIdempotencyInput): Promise<boolean>;
	purgeExpiredIdempotencyKeys(now?: Date): Promise<number>;
	purgeExpiredAndStaleIdempotencyKeys(now?: Date): Promise<number>;
	listInterruptedSessionCandidates(): Promise<InterruptedSessionCandidate[]>;
	reconcileInterruptedSessionById(
		sessionId: string,
		userId: string,
		fencingToken?: number,
	): Promise<ReconciledInterruptedSession | undefined>;
	reconcileInterruptedSessions(): Promise<ReconciledInterruptedSession[]>;
	getPoolMetrics?(): MysqlPoolMetricsSnapshot;
	healthCheck(): Promise<SessionRepositoryHealth>;
	close(): Promise<void>;
}

export class InvalidCursorError extends Error {
	constructor(message = "游标格式无效") {
		super(message);
		this.name = "InvalidCursorError";
	}
}

export interface SessionCursor {
	updatedAt: string;
	id: string;
}

export interface MessageCursor {
	seq: number;
}

export function encodeSessionCursor(session: Pick<SessionRecord, "updatedAt" | "id">): string {
	return Buffer.from(JSON.stringify({ u: session.updatedAt, i: session.id }), "utf8").toString("base64url");
}

export function decodeSessionCursor(raw: string): SessionCursor {
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
	} catch {
		throw new InvalidCursorError("会话游标无法解析");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new InvalidCursorError("会话游标结构非法");
	}
	const record = parsed as Record<string, unknown>;
	if (typeof record.u !== "string" || !record.u || typeof record.i !== "string" || !record.i) {
		throw new InvalidCursorError("会话游标缺少必要字段");
	}
	const ms = Date.parse(record.u);
	if (!Number.isFinite(ms)) {
		throw new InvalidCursorError("会话游标时间戳非法");
	}
	return { updatedAt: new Date(ms).toISOString(), id: record.i };
}

export function encodeMessageCursor(message: Pick<MessageRecord, "seq">): string {
	return Buffer.from(JSON.stringify({ s: message.seq }), "utf8").toString("base64url");
}

export function decodeMessageCursor(raw: string): MessageCursor {
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
	} catch {
		throw new InvalidCursorError("消息游标无法解析");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new InvalidCursorError("消息游标结构非法");
	}
	const record = parsed as Record<string, unknown>;
	if (typeof record.s !== "number" || !Number.isSafeInteger(record.s) || record.s < 0) {
		throw new InvalidCursorError("消息游标序号非法");
	}
	return { seq: record.s };
}

export function normalizePageLimit(limit: number | undefined, fallback = 20, max = 100): number {
	if (limit === undefined) return fallback;
	if (!Number.isSafeInteger(limit) || limit < 1) return fallback;
	return Math.min(limit, max);
}
