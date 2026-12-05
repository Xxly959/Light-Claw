/** Library entry point. Importing this module does not load credentials or start a transport. */

export { ProviderGovernor, type ProviderGovernorOptions, TokenBucketLimiter } from "./concurrency/rate-limiter.js";
export { GlobalRunScheduler, type GlobalSchedulerOptions, type SchedulerSnapshot } from "./concurrency/scheduler.js";
export type { LightClawConfig, LightClawFeatures, LlmExecutionMode, TransportKind } from "./config.js";
export { loadConfig } from "./config.js";
export { featureEnabled } from "./features.js";
export {
	type AuthenticatedHttpActor,
	extractPresentedApiKey,
	HttpApiKeyAuthenticator,
	parseHttpApiKeys,
} from "./http/auth.js";
export { buildOpenApiDocument, type OpenApiOptions, renderOfflineDocsHtml } from "./http/openapi.js";
export {
	type ApiEnvelope,
	DEFAULT_MAX_JSON_BODY_BYTES,
	envelopeError,
	envelopeSuccess,
	extractLastEventId,
	HttpApiError,
	type HttpErrorCode,
	type HttpJsonResult,
	parseJsonBody,
	resolveRequestId,
	toErrorResponse,
} from "./http/protocol.js";
export {
	type HttpRateLimitDecision,
	type HttpUserRateLimiter,
	InMemoryUserRateLimiter,
	type InMemoryUserRateLimiterOptions,
} from "./http/rate-limit.js";
export {
	type CreateRunBody,
	CreateRunBodySchema,
	type CreateSessionBody,
	CreateSessionBodySchema,
	RunDtoSchema,
	type SendMessageBody,
	SendMessageBodySchema,
	validateRunIdParam,
	validateSchema,
} from "./http/schemas.js";
export {
	type CreateSessionRunRequest,
	HttpSessionService,
	type HttpSessionServiceOptions,
	httpChannelIdForSession,
	type MessageDto,
	type RunDto,
	type RunStreamFrame,
	type SendSessionMessageInput,
	type SendSessionMessageResult,
	type SessionDto,
	type SessionStreamEvent,
	type SubscribeRunEventsInput,
	toMessageDto,
	toRunDto,
	toSessionDto,
} from "./http/session-service.js";
export type { McpManager } from "./mcp/manager.js";
export { createMcpManager } from "./mcp/manager.js";
export type { McpServerConfig, McpServerSnapshot } from "./mcp/types.js";
export { MetricsRegistry } from "./ops/metrics.js";
export { OpsHttpServer, type OpsServerOptions } from "./ops/server.js";
export {
	checkRedisHealth,
	createRedisClient,
	type RedisEvalClientLike,
	type RedisHealthSnapshot,
} from "./redis/client.js";
export {
	REDIS_TOKEN_BUCKET_SCRIPT,
	RedisUserRateLimiter,
	type RedisUserRateLimiterOptions,
} from "./redis/rate-limiter.js";
export {
	InMemorySessionLock,
	REDIS_SESSION_LOCK_ACQUIRE_SCRIPT,
	REDIS_SESSION_LOCK_RELEASE_SCRIPT,
	REDIS_SESSION_LOCK_RENEW_SCRIPT,
	RedisSessionLock,
	type RedisSessionLockOptions,
	SessionLockAbortedError,
	type SessionLockAcquireOptions,
	type SessionLockEvent,
	type SessionLockLease,
	type SessionLockProvider,
	SessionLockTimeoutError,
	SessionLockUnavailableError,
} from "./redis/session-lock.js";
export type { RuntimeOptions } from "./runtime.js";
export { createLightClawRuntime } from "./runtime.js";
export {
	createSessionRepository,
	type SessionDbDriver,
	type SessionRepositoryFactoryOptions,
} from "./storage/factory.js";
export {
	buildMysqlPoolOptions,
	type MysqlConnectionLike,
	type MysqlPoolLike,
	MysqlSessionRepository,
	type MysqlStoreConfig,
} from "./storage/mysql-store.js";
export {
	type AppendMessageInput,
	type AppendSessionRunEventInput,
	type CompleteSessionRunInput,
	type CreateSessionInput,
	type CreateSessionRunInput,
	type CursorPage,
	INTERRUPTED_MESSAGE_CONTENT,
	type InterruptedSessionCandidate,
	InvalidCursorError,
	isTerminalRunStatus,
	type MarkRunRunningInput,
	type MessageRecord,
	type MessageRole,
	type ReconciledInterruptedSession,
	type RenewRunLeaseInput,
	type SessionRecord,
	type SessionRepository,
	type SessionRepositoryHealth,
	type SessionRunEventRecord,
	type SessionRunEventType,
	type SessionRunRecord,
	type SessionRunStatus,
	StaleFencingTokenError,
} from "./storage/session-repository.js";
export { SqliteControlStore, SqliteSessionRepository, type SqliteStoreStats } from "./storage/sqlite-store.js";
export type { Attachment, ChannelStoreConfig, LoggedMessage } from "./store.js";
export { ChannelStore } from "./store.js";
export type { ChatChannel, ChatContext, ChatEvent, ChatHandler, ChatTransport, ChatUser } from "./transport.js";
