export { featureEnabled } from "./features.js";

import { parseHttpApiKeys } from "./http/auth.js";
import { loadMcpServerConfigs } from "./mcp/config.js";
import type { McpServerConfig } from "./mcp/types.js";
import { parseModelPricingJson } from "./pricing.js";
import type { SessionDbDriver } from "./storage/factory.js";
import type { MysqlStoreConfig } from "./storage/mysql-store.js";

export type TransportKind = "feishu" | "slack" | "http";
export type LlmExecutionMode = "live" | "mock";

export interface LightClawFeatures {
	goals: boolean;
	acceptance: boolean;
	feishu: boolean;
	controls: boolean;
	scheduling: boolean;
	optimization: boolean;
	infrastructure: boolean;
}

function loadFeatures(env: NodeJS.ProcessEnv): LightClawFeatures {
	const flag = (name: string): boolean => {
		const value = env[`LIGHTCLAW_FEATURE_${name}`]?.trim().toLowerCase();
		if (value === undefined || value === "true") return true;
		if (value === "false") return false;
		throw new Error(`LIGHTCLAW_FEATURE_${name} 必须是 true 或 false`);
	};
	return {
		goals: flag("GOALS"),
		acceptance: flag("ACCEPTANCE"),
		feishu: flag("FEISHU"),
		controls: flag("CONTROLS"),
		scheduling: flag("SCHEDULING"),
		optimization: flag("OPTIMIZATION"),
		infrastructure: flag("INFRASTRUCTURE"),
	};
}

export interface ModelFallback {
	provider: string;
	id: string;
}

export interface LightClawConfig {
	features?: Partial<LightClawFeatures>;
	transport: TransportKind;
	modelProvider: string;
	modelId: string;
	/** Explicit upstream ModelRegistry definitions for private gateways. */
	modelsFile?: string;
	modelFallbacks?: ModelFallback[];
	openaiBaseUrl?: string;
	promptInstructions?: string;
	controlDir?: string;
	controlAdminUserIds?: string[];
	/** 可信用户名单；为空时所有平台来源视为可信，保持加固前行为。 */
	trustedUserIds?: string[];
	/** 频道能力策略；两个变量都缺省时授予全部能力。 */
	channelPolicyJson?: string;
	channelPolicyMapJson?: string;
	approvalTtlMs?: number;
	goalConfirmationTtlMs?: number;
	modelAttemptTimeoutMs?: number;
	scheduleMisfireMaxLatenessMs?: number;
	/** enforce 走裁决；off 为应急回滚开关，全部放行但仍写审计摘要。 */
	policyMode?: "enforce" | "off";
	auditPayloadMode?: "off" | "digest" | "full";
	/** 频道到专属容器名的映射；配置后该频道只挂自己的目录。 */
	channelContainers?: Record<string, string>;
	/** 频道没有专属容器时：shared 用共享容器，deny 拒绝执行。 */
	sandboxFallback?: "shared" | "deny";
	maxGoalCycles: number;
	maxGoalFailures: number;
	maxStaleCycles: number;
	maxRunDurationMs?: number;
	maxRunToolCalls?: number;
	maxRunTokens?: number;
	maxRunCost?: number;
	maxGoalCost?: number;
	cacheReadTokenWeight?: number;
	modelPricingJson?: string;
	memoryAbstentionGuard?: boolean;
	bashTimeoutSeconds?: number;
	platformTimeoutMs?: number;
	feishuCardPatchIntervalMs?: number;
	queueMaxPending?: number;
	queueMaxWaitMs?: number;
	channelCacheMaxEntries?: number;
	channelCacheIdleTtlMs?: number;
	feishu?: { appId: string; appSecret: string };
	slack?: { appToken: string; botToken: string };
	mcpServers?: Record<string, McpServerConfig>;
	sqliteEnabled?: boolean;
	maxConcurrentRuns?: number;
	maxWaitingRuns?: number;
	schedulerWaitMs?: number;
	providerMaxConcurrency?: number;
	providerRpm?: number;
	opsHost?: string;
	opsPort?: number;
	opsAuthToken?: string;
	dbDriver?: SessionDbDriver;
	mysql?: MysqlStoreConfig;
	llmMode?: LlmExecutionMode;
	httpApiKeys?: Record<string, string>;
	idempotencyTtlMs?: number;
	idempotencyLeaseMs?: number;
	httpRateLimitEnabled?: boolean;
	httpRateLimitCapacity?: number;
	httpRateLimitRefillPerSec?: number;
	instanceId?: string;
	redisUrl?: string;
	sessionLockMode?: "memory" | "redis";
	sessionLockTtlMs?: number;
	sessionLockWaitMs?: number;
	rateLimitBackend?: "memory" | "redis";
	disableRunnerCache?: boolean;
	fauxTtftMs?: number;
	fauxTokensPerSecond?: number;
	runLeaseMs?: number;
	runDeltaFlushMs?: number;
	runDeltaFlushChars?: number;
	runPollIntervalMs?: number;
}

function splitList(value: string | undefined): string[] {
	return [
		...new Set(
			(value ?? "")
				.split(",")
				.map((item) => item.trim())
				.filter(Boolean),
		),
	];
}

/** 形如 `provider/model,provider/model`；模型 ID 自身可含斜杠。 */
function parseModelFallbacks(value: string | undefined): ModelFallback[] {
	return splitList(value).map((entry) => {
		const separator = entry.indexOf("/");
		if (separator <= 0 || separator === entry.length - 1)
			throw new Error(`LIGHTCLAW_MODEL_FALLBACKS 条目必须是 provider/model：${entry}`);
		return { provider: entry.slice(0, separator), id: entry.slice(separator + 1) };
	});
}

function parseEnum<T extends string>(value: string | undefined, allowed: readonly T[], name: string, fallback: T): T {
	const normalized = value?.trim().toLowerCase();
	if (normalized === undefined || normalized === "") return fallback;
	if (!allowed.includes(normalized as T)) throw new Error(`${name} 只能是 ${allowed.join("、")}`);
	return normalized as T;
}

/** 频道到专属容器名的映射。非法项在启动时失败，避免静默退化为共享容器。 */
function parseChannelContainers(value: string | undefined): Record<string, string> {
	const result: Record<string, string> = {};
	if (value === undefined || !value.trim()) return result;
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch (error) {
		throw new Error(
			`LIGHTCLAW_CHANNEL_CONTAINERS_JSON 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error("LIGHTCLAW_CHANNEL_CONTAINERS_JSON 必须是 JSON 对象");
	for (const [channelId, container] of Object.entries(parsed as Record<string, unknown>)) {
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(channelId)) throw new Error(`频道容器映射含非法频道 ID：${channelId}`);
		if (typeof container !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container))
			throw new Error(`频道 ${channelId} 的容器名非法`);
		result[channelId] = container;
	}
	return result;
}

function positiveInteger(
	value: string | undefined,
	fallback: number,
	name: string,
	maximum = Number.MAX_SAFE_INTEGER,
): number {
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
		throw new Error(`${name} 必须是 1 到 ${maximum} 之间的正整数`);
	}
	return parsed;
}

function positiveNumber(
	value: string | undefined,
	name: string,
	minimum = 0,
	inclusiveMinimum = false,
): number | undefined {
	if (value === undefined || !value.trim()) return undefined;
	const parsed = Number(value);
	const validMin = inclusiveMinimum ? parsed >= minimum : parsed > minimum;
	if (!Number.isFinite(parsed) || !validMin) {
		throw new Error(`${name} 必须是${inclusiveMinimum ? "不小于" : "大于"} ${minimum} 的有限数字`);
	}
	return parsed;
}

function optionalBoolean(value: string | undefined, fallback: boolean, name: string): boolean {
	const raw = value?.trim().toLowerCase();
	if (raw === undefined || raw === "") return fallback;
	if (raw === "true") return true;
	if (raw === "false") return false;
	throw new Error(`${name} 必须是 true 或 false`);
}

function optionalPort(value: string | undefined, name: string): number | undefined {
	if (value === undefined || !value.trim()) return undefined;
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
		throw new Error(`${name} 必须是 0 到 65535 之间的整数`);
	}
	return parsed;
}

function isLoopbackOpsHost(host: string): boolean {
	const normalized = host.trim().toLowerCase();
	return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

function required(env: NodeJS.ProcessEnv, name: string): string {
	const value = env[name]?.trim();
	if (!value) throw new Error(`缺少环境变量：${name}`);
	return value;
}

/**
 * 只加载非凭证配置。供 `--isolation-report` 使用：评审场景通常没有平台凭证，
 * 但隔离等级与策略状态仍然可以完整读出。
 */
export function loadConfigForDiagnostics(env: NodeJS.ProcessEnv = process.env): LightClawConfig {
	return loadBase(env);
}

function loadBase(env: NodeJS.ProcessEnv = process.env): LightClawConfig {
	const transportValue = env.LIGHTCLAW_TRANSPORT?.trim().toLowerCase() || "feishu";
	if (transportValue !== "feishu" && transportValue !== "slack" && transportValue !== "http") {
		throw new Error("LIGHTCLAW_TRANSPORT 只支持 feishu、slack 或 http");
	}
	const features = loadFeatures(env);
	const transport: TransportKind = transportValue === "http" ? "http" : features.feishu ? transportValue : "slack";
	const dbDriver = parseEnum(env.LIGHTCLAW_DB_DRIVER, ["sqlite", "mysql"] as const, "LIGHTCLAW_DB_DRIVER", "sqlite");
	const llmMode = parseEnum(env.LIGHTCLAW_LLM_MODE, ["live", "mock"] as const, "LIGHTCLAW_LLM_MODE", "live");
	const httpApiKeys = parseHttpApiKeys({
		keysCsv: env.LIGHTCLAW_HTTP_API_KEYS,
		keysJson: env.LIGHTCLAW_HTTP_API_KEYS_JSON,
	});
	const mysqlUrl = env.LIGHTCLAW_MYSQL_URL?.trim() || undefined;
	const mysqlPort = optionalPort(env.LIGHTCLAW_MYSQL_PORT, "LIGHTCLAW_MYSQL_PORT") ?? 3306;
	const mysqlPoolSize = positiveInteger(env.LIGHTCLAW_MYSQL_POOL_SIZE, 10, "LIGHTCLAW_MYSQL_POOL_SIZE", 128);
	const mysql: MysqlStoreConfig | undefined =
		dbDriver === "mysql" || mysqlUrl || env.LIGHTCLAW_MYSQL_HOST?.trim() || env.LIGHTCLAW_MYSQL_DATABASE?.trim()
			? {
					url: mysqlUrl,
					host: env.LIGHTCLAW_MYSQL_HOST?.trim() || "127.0.0.1",
					port: mysqlPort,
					user: env.LIGHTCLAW_MYSQL_USER?.trim() || "root",
					password: env.LIGHTCLAW_MYSQL_PASSWORD ?? "",
					database: env.LIGHTCLAW_MYSQL_DATABASE?.trim() || "lightclaw",
					connectionLimit: mysqlPoolSize,
				}
			: undefined;
	if (env.LIGHTCLAW_CONTROL_DIR !== undefined && !env.LIGHTCLAW_CONTROL_DIR.trim())
		throw new Error("LIGHTCLAW_CONTROL_DIR 不能为空");

	return {
		features,
		transport,
		controlDir: env.LIGHTCLAW_CONTROL_DIR?.trim(),
		controlAdminUserIds: [
			...new Set(
				(env.LIGHTCLAW_CONTROL_ADMIN_USER_IDS ?? "")
					.split(",")
					.map((id) => id.trim())
					.filter(Boolean),
			),
		],
		modelProvider: env.LIGHTCLAW_MODEL_PROVIDER?.trim() || "zai",
		modelId: env.LIGHTCLAW_MODEL_ID?.trim() || "glm-5.3-flash",
		modelsFile: env.LIGHTCLAW_MODELS_FILE?.trim() || undefined,
		modelFallbacks: parseModelFallbacks(env.LIGHTCLAW_MODEL_FALLBACKS),
		openaiBaseUrl: env.OPENAI_BASE_URL?.trim() || undefined,
		promptInstructions: env.LIGHTCLAW_PROMPT_INSTRUCTIONS?.trim() || undefined,
		trustedUserIds: splitList(env.LIGHTCLAW_TRUSTED_USER_IDS),
		channelContainers: parseChannelContainers(env.LIGHTCLAW_CHANNEL_CONTAINERS_JSON),
		sandboxFallback: parseEnum(
			env.LIGHTCLAW_SANDBOX_FALLBACK,
			["shared", "deny"] as const,
			"LIGHTCLAW_SANDBOX_FALLBACK",
			"shared",
		),
		channelPolicyJson: env.LIGHTCLAW_CHANNEL_POLICY_JSON?.trim() || undefined,
		channelPolicyMapJson: env.LIGHTCLAW_CHANNEL_POLICY_MAP_JSON?.trim() || undefined,
		scheduleMisfireMaxLatenessMs: positiveInteger(
			env.LIGHTCLAW_SCHEDULE_MISFIRE_MAX_LATENESS_MS,
			300_000,
			"LIGHTCLAW_SCHEDULE_MISFIRE_MAX_LATENESS_MS",
		),
		modelAttemptTimeoutMs: positiveInteger(
			env.LIGHTCLAW_MODEL_ATTEMPT_TIMEOUT_MS,
			120_000,
			"LIGHTCLAW_MODEL_ATTEMPT_TIMEOUT_MS",
			2_147_483_647,
		),
		goalConfirmationTtlMs: positiveInteger(
			env.LIGHTCLAW_GOAL_CONFIRMATION_TTL_MS,
			1_800_000,
			"LIGHTCLAW_GOAL_CONFIRMATION_TTL_MS",
			2_147_483_647,
		),
		approvalTtlMs: positiveInteger(
			env.LIGHTCLAW_APPROVAL_TTL_MS,
			1_800_000,
			"LIGHTCLAW_APPROVAL_TTL_MS",
			2_147_483_647,
		),
		policyMode: parseEnum(env.LIGHTCLAW_POLICY_MODE, ["enforce", "off"] as const, "LIGHTCLAW_POLICY_MODE", "enforce"),
		auditPayloadMode: parseEnum(
			env.LIGHTCLAW_AUDIT_PAYLOAD_MODE,
			["off", "digest", "full"] as const,
			"LIGHTCLAW_AUDIT_PAYLOAD_MODE",
			"digest",
		),
		maxGoalCycles: positiveInteger(env.LIGHTCLAW_GOAL_MAX_CYCLES, 8, "LIGHTCLAW_GOAL_MAX_CYCLES"),
		maxGoalFailures: positiveInteger(env.LIGHTCLAW_GOAL_MAX_FAILURES, 2, "LIGHTCLAW_GOAL_MAX_FAILURES"),
		maxStaleCycles: positiveInteger(env.LIGHTCLAW_GOAL_MAX_STALE_CYCLES, 2, "LIGHTCLAW_GOAL_MAX_STALE_CYCLES"),
		maxRunDurationMs: positiveInteger(
			env.LIGHTCLAW_RUN_MAX_DURATION_MS,
			300_000,
			"LIGHTCLAW_RUN_MAX_DURATION_MS",
			2_147_483_647,
		),
		maxRunToolCalls: positiveInteger(env.LIGHTCLAW_RUN_MAX_TOOL_CALLS, 100, "LIGHTCLAW_RUN_MAX_TOOL_CALLS"),
		maxRunTokens: positiveInteger(env.LIGHTCLAW_RUN_MAX_TOKENS, 100_000, "LIGHTCLAW_RUN_MAX_TOKENS"),
		maxRunCost: positiveNumber(env.LIGHTCLAW_RUN_MAX_COST, "LIGHTCLAW_RUN_MAX_COST", 0, false),
		maxGoalCost: positiveNumber(env.LIGHTCLAW_GOAL_MAX_COST, "LIGHTCLAW_GOAL_MAX_COST", 0, false),
		cacheReadTokenWeight: positiveNumber(
			env.LIGHTCLAW_CACHE_READ_TOKEN_WEIGHT,
			"LIGHTCLAW_CACHE_READ_TOKEN_WEIGHT",
			0,
			true,
		),
		modelPricingJson: (() => {
			const raw = env.LIGHTCLAW_MODEL_PRICING_JSON?.trim() || undefined;
			parseModelPricingJson(raw);
			return raw;
		})(),
		memoryAbstentionGuard: (() => {
			const raw = env.LIGHTCLAW_MEMORY_ABSTENTION_GUARD?.trim().toLowerCase();
			if (raw === undefined || raw === "" || raw === "true") return true;
			if (raw === "false") return false;
			throw new Error("LIGHTCLAW_MEMORY_ABSTENTION_GUARD 必须是 true 或 false");
		})(),
		queueMaxPending: positiveInteger(env.LIGHTCLAW_QUEUE_MAX_PENDING, 5, "LIGHTCLAW_QUEUE_MAX_PENDING"),
		channelCacheMaxEntries: positiveInteger(
			env.LIGHTCLAW_CHANNEL_CACHE_MAX_ENTRIES,
			128,
			"LIGHTCLAW_CHANNEL_CACHE_MAX_ENTRIES",
		),
		channelCacheIdleTtlMs: positiveInteger(
			env.LIGHTCLAW_CHANNEL_CACHE_IDLE_TTL_MS,
			900_000,
			"LIGHTCLAW_CHANNEL_CACHE_IDLE_TTL_MS",
			2_147_483_647,
		),
		queueMaxWaitMs: positiveInteger(
			env.LIGHTCLAW_QUEUE_MAX_WAIT_MS,
			300_000,
			"LIGHTCLAW_QUEUE_MAX_WAIT_MS",
			2_147_483_647,
		),
		bashTimeoutSeconds: positiveInteger(
			env.LIGHTCLAW_BASH_TIMEOUT_SECONDS,
			120,
			"LIGHTCLAW_BASH_TIMEOUT_SECONDS",
			2_147_483,
		),
		platformTimeoutMs: positiveInteger(
			env.LIGHTCLAW_PLATFORM_TIMEOUT_MS,
			30_000,
			"LIGHTCLAW_PLATFORM_TIMEOUT_MS",
			2_147_483_647,
		),
		feishuCardPatchIntervalMs:
			env.LIGHTCLAW_FEISHU_CARD_PATCH_MS !== undefined
				? positiveInteger(env.LIGHTCLAW_FEISHU_CARD_PATCH_MS, 800, "LIGHTCLAW_FEISHU_CARD_PATCH_MS", 60_000)
				: 800,
		mcpServers: (() => {
			const loaded = loadMcpServerConfigs(env);
			return Object.keys(loaded).length > 0 ? loaded : undefined;
		})(),
		sqliteEnabled: optionalBoolean(env.LIGHTCLAW_SQLITE_ENABLED, true, "LIGHTCLAW_SQLITE_ENABLED"),
		maxConcurrentRuns: positiveInteger(env.LIGHTCLAW_MAX_CONCURRENT_RUNS, 4, "LIGHTCLAW_MAX_CONCURRENT_RUNS", 512),
		maxWaitingRuns: positiveInteger(env.LIGHTCLAW_MAX_WAITING_RUNS, 64, "LIGHTCLAW_MAX_WAITING_RUNS", 2048),
		schedulerWaitMs: positiveInteger(env.LIGHTCLAW_SCHEDULER_WAIT_MS, 60_000, "LIGHTCLAW_SCHEDULER_WAIT_MS", 600_000),
		providerMaxConcurrency: positiveInteger(
			env.LIGHTCLAW_PROVIDER_MAX_CONCURRENCY,
			8,
			"LIGHTCLAW_PROVIDER_MAX_CONCURRENCY",
			512,
		),
		providerRpm: env.LIGHTCLAW_PROVIDER_RPM?.trim()
			? positiveInteger(env.LIGHTCLAW_PROVIDER_RPM, 60, "LIGHTCLAW_PROVIDER_RPM", 10_000)
			: undefined,
		...(() => {
			const opsHost =
				(transport === "http" ? env.LIGHTCLAW_HTTP_HOST?.trim() : undefined) ||
				env.LIGHTCLAW_OPS_HOST?.trim() ||
				"127.0.0.1";
			const rawHttpPort =
				transport === "http" ? optionalPort(env.LIGHTCLAW_HTTP_PORT, "LIGHTCLAW_HTTP_PORT") : undefined;
			const opsPort =
				rawHttpPort ??
				optionalPort(env.LIGHTCLAW_OPS_PORT, "LIGHTCLAW_OPS_PORT") ??
				(transport === "http" ? 8080 : undefined);
			const opsAuthToken = env.LIGHTCLAW_OPS_AUTH_TOKEN?.trim() || undefined;
			if (opsPort !== undefined && !isLoopbackOpsHost(opsHost) && !opsAuthToken) {
				throw new Error(`LIGHTCLAW_OPS_HOST=${opsHost} 为非回环地址，必须设置 LIGHTCLAW_OPS_AUTH_TOKEN`);
			}
			if (transport === "http" && !isLoopbackOpsHost(opsHost) && Object.keys(httpApiKeys).length === 0) {
				throw new Error(`HTTP 监听非回环地址 ${opsHost} 时必须设置 LIGHTCLAW_HTTP_API_KEYS`);
			}
			return { opsHost, opsPort, opsAuthToken };
		})(),
		dbDriver,
		mysql,
		llmMode,
		httpApiKeys: Object.keys(httpApiKeys).length > 0 ? httpApiKeys : undefined,
		idempotencyTtlMs: positiveInteger(
			env.LIGHTCLAW_IDEMPOTENCY_TTL_MS,
			86_400_000,
			"LIGHTCLAW_IDEMPOTENCY_TTL_MS",
			2_147_483_647,
		),
		idempotencyLeaseMs: positiveInteger(
			env.LIGHTCLAW_IDEMPOTENCY_LEASE_MS,
			60_000,
			"LIGHTCLAW_IDEMPOTENCY_LEASE_MS",
			3_600_000,
		),
		httpRateLimitEnabled: optionalBoolean(env.LIGHTCLAW_RATE_LIMIT_ENABLED, false, "LIGHTCLAW_RATE_LIMIT_ENABLED"),
		httpRateLimitCapacity: positiveInteger(
			env.LIGHTCLAW_RATE_LIMIT_CAPACITY,
			20,
			"LIGHTCLAW_RATE_LIMIT_CAPACITY",
			100_000,
		),
		httpRateLimitRefillPerSec:
			positiveNumber(env.LIGHTCLAW_RATE_LIMIT_REFILL_PER_SEC, "LIGHTCLAW_RATE_LIMIT_REFILL_PER_SEC", 0, false) ?? 5,
		...(() => {
			const instanceId = env.LIGHTCLAW_INSTANCE_ID?.trim() || undefined;
			const redisUrl = env.LIGHTCLAW_REDIS_URL?.trim() || undefined;
			const sessionLockMode = parseEnum(
				env.LIGHTCLAW_SESSION_LOCK_MODE,
				["memory", "redis"] as const,
				"LIGHTCLAW_SESSION_LOCK_MODE",
				redisUrl ? "redis" : "memory",
			);
			const rateLimitBackend = parseEnum(
				env.LIGHTCLAW_RATE_LIMIT_BACKEND,
				["memory", "redis"] as const,
				"LIGHTCLAW_RATE_LIMIT_BACKEND",
				redisUrl ? "redis" : "memory",
			);
			const httpRateLimitEnabled = optionalBoolean(
				env.LIGHTCLAW_RATE_LIMIT_ENABLED,
				false,
				"LIGHTCLAW_RATE_LIMIT_ENABLED",
			);
			if (!redisUrl && (sessionLockMode === "redis" || (httpRateLimitEnabled && rateLimitBackend === "redis"))) {
				throw new Error("启用 Redis 分布式锁或限流时必须配置 LIGHTCLAW_REDIS_URL");
			}
			const sessionLockTtlMs = positiveInteger(
				env.LIGHTCLAW_SESSION_LOCK_TTL_MS,
				30_000,
				"LIGHTCLAW_SESSION_LOCK_TTL_MS",
				600_000,
			);
			if (sessionLockTtlMs < 1_000) {
				throw new Error("LIGHTCLAW_SESSION_LOCK_TTL_MS 不能小于 1000");
			}
			const sessionLockWaitMs = positiveInteger(
				env.LIGHTCLAW_SESSION_LOCK_WAIT_MS,
				10_000,
				"LIGHTCLAW_SESSION_LOCK_WAIT_MS",
				300_000,
			);
			if (sessionLockWaitMs < 100) {
				throw new Error("LIGHTCLAW_SESSION_LOCK_WAIT_MS 不能小于 100");
			}
			const disableRunnerCache = optionalBoolean(
				env.LIGHTCLAW_DISABLE_RUNNER_CACHE,
				false,
				"LIGHTCLAW_DISABLE_RUNNER_CACHE",
			);
			return {
				instanceId,
				redisUrl,
				sessionLockMode,
				sessionLockTtlMs,
				sessionLockWaitMs,
				rateLimitBackend,
				disableRunnerCache,
			};
		})(),
		fauxTtftMs: (() => {
			const val = positiveNumber(env.LIGHTCLAW_FAUX_TTFT_MS, "LIGHTCLAW_FAUX_TTFT_MS", 0, true);
			if (val === undefined) return 0;
			if (!Number.isSafeInteger(val) || val > 30_000) {
				throw new Error("LIGHTCLAW_FAUX_TTFT_MS 必须是 0 到 30000 之间的整数");
			}
			return val;
		})(),
		fauxTokensPerSecond: positiveNumber(env.LIGHTCLAW_FAUX_TOKENS_PER_SEC, "LIGHTCLAW_FAUX_TOKENS_PER_SEC", 0, false),
		runLeaseMs: (() => {
			const val = positiveInteger(env.LIGHTCLAW_RUN_LEASE_MS, 30_000, "LIGHTCLAW_RUN_LEASE_MS", 300_000);
			if (val < 1_000) throw new Error("LIGHTCLAW_RUN_LEASE_MS 不能小于 1000");
			return val;
		})(),
		runDeltaFlushMs: (() => {
			const val = positiveInteger(env.LIGHTCLAW_RUN_DELTA_FLUSH_MS, 100, "LIGHTCLAW_RUN_DELTA_FLUSH_MS", 5_000);
			if (val < 10) throw new Error("LIGHTCLAW_RUN_DELTA_FLUSH_MS 不能小于 10");
			return val;
		})(),
		runDeltaFlushChars: positiveInteger(
			env.LIGHTCLAW_RUN_DELTA_FLUSH_CHARS,
			32,
			"LIGHTCLAW_RUN_DELTA_FLUSH_CHARS",
			4_096,
		),
		runPollIntervalMs: (() => {
			const val = positiveInteger(env.LIGHTCLAW_RUN_POLL_MS, 200, "LIGHTCLAW_RUN_POLL_MS", 5_000);
			if (val < 20) throw new Error("LIGHTCLAW_RUN_POLL_MS 不能小于 20");
			return val;
		})(),
	};
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LightClawConfig {
	const base = loadBase(env);

	if (base.transport === "http") {
		return base;
	}

	if (base.transport === "feishu") {
		return {
			...base,
			feishu: {
				appId: required(env, "LIGHTCLAW_FEISHU_APP_ID"),
				appSecret: required(env, "LIGHTCLAW_FEISHU_APP_SECRET"),
			},
		};
	}

	return {
		...base,
		slack: {
			appToken: required(env, "LIGHTCLAW_SLACK_APP_TOKEN"),
			botToken: required(env, "LIGHTCLAW_SLACK_BOT_TOKEN"),
		},
	};
}
