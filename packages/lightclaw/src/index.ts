/** Library entry point. Importing this module does not load credentials or start a transport. */

export { ProviderGovernor, type ProviderGovernorOptions, TokenBucketLimiter } from "./concurrency/rate-limiter.js";
export { GlobalRunScheduler, type GlobalSchedulerOptions, type SchedulerSnapshot } from "./concurrency/scheduler.js";
export type { LightClawConfig, LightClawFeatures, TransportKind } from "./config.js";
export { loadConfig } from "./config.js";
export { featureEnabled } from "./features.js";
export type { McpManager } from "./mcp/manager.js";
export { createMcpManager } from "./mcp/manager.js";
export type { McpServerConfig, McpServerSnapshot } from "./mcp/types.js";
export { MetricsRegistry } from "./ops/metrics.js";
export { OpsHttpServer, type OpsServerOptions } from "./ops/server.js";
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
	type CreateSessionInput,
	type CursorPage,
	InvalidCursorError,
	type MessageRecord,
	type MessageRole,
	type SessionRecord,
	type SessionRepository,
	type SessionRepositoryHealth,
} from "./storage/session-repository.js";
export { SqliteControlStore, SqliteSessionRepository, type SqliteStoreStats } from "./storage/sqlite-store.js";
export type { Attachment, ChannelStoreConfig, LoggedMessage } from "./store.js";
export { ChannelStore } from "./store.js";
export type { ChatChannel, ChatContext, ChatEvent, ChatHandler, ChatTransport, ChatUser } from "./transport.js";
