import { HttpApiError } from "../http/protocol.js";
import type { HttpRateLimitDecision, HttpUserRateLimiter } from "../http/rate-limit.js";
import type { RedisEvalClientLike } from "./client.js";

export const REDIS_TOKEN_BUCKET_SCRIPT = `-- lightclaw:rate_limit:token_bucket
-- KEYS[1] = bucketKey
-- ARGV[1] = capacity, ARGV[2] = refillPerSecond
local cap = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local t = redis.call("TIME")
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local vals = redis.call("HMGET", KEYS[1], "tokens", "ts")
local tokens = tonumber(vals[1])
local lastTs = tonumber(vals[2])

if tokens == nil or lastTs == nil then
  tokens = cap
  lastTs = nowMs
else
  local elapsedSec = math.max(0, (nowMs - lastTs) / 1000)
  tokens = math.min(cap, tokens + elapsedSec * rate)
  lastTs = nowMs
end

local allowed = 0
local retryAfterSec = 0
if tokens >= 1 then
  allowed = 1
  tokens = tokens - 1
else
  local deficit = math.max(0.001, 1 - tokens)
  retryAfterSec = math.max(1, math.ceil(deficit / rate))
end

local ttlMs = math.max(60000, math.ceil((cap / rate) * 2000))
redis.call("HSET", KEYS[1], "tokens", tostring(tokens), "ts", tostring(lastTs))
redis.call("PEXPIRE", KEYS[1], ttlMs)

local remaining = math.max(0, math.floor(tokens))
return { allowed, remaining, retryAfterSec }`;

export interface RedisUserRateLimiterOptions {
	client: RedisEvalClientLike;
	capacity: number;
	refillPerSecond: number;
	keyPrefix?: string;
}

/** 多实例共享 Redis Lua 令牌桶限流器（基于 Redis TIME，Redis 异常时 Fail-Closed 返回 503）。 */
export class RedisUserRateLimiter implements HttpUserRateLimiter {
	private readonly client: RedisEvalClientLike;
	private readonly capacity: number;
	private readonly refillPerSecond: number;
	private readonly keyPrefix: string;

	constructor(options: RedisUserRateLimiterOptions) {
		if (!Number.isFinite(options.capacity) || options.capacity <= 0) {
			throw new Error("RedisUserRateLimiter capacity 必须大于 0");
		}
		if (!Number.isFinite(options.refillPerSecond) || options.refillPerSecond <= 0) {
			throw new Error("RedisUserRateLimiter refillPerSecond 必须大于 0");
		}
		this.client = options.client;
		this.capacity = options.capacity;
		this.refillPerSecond = options.refillPerSecond;
		this.keyPrefix = options.keyPrefix ?? "lightclaw:rl:user:";
	}

	async consume(userId: string): Promise<HttpRateLimitDecision> {
		const key = `${this.keyPrefix}${userId}`;
		let rawResult: unknown;
		try {
			rawResult = await this.client.eval(REDIS_TOKEN_BUCKET_SCRIPT, 1, key, this.capacity, this.refillPerSecond);
		} catch (error) {
			throw new HttpApiError(
				503,
				"UPSTREAM_UNAVAILABLE",
				`Redis 限流服务不可用：${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!Array.isArray(rawResult) || rawResult.length < 3) {
			throw new HttpApiError(503, "UPSTREAM_UNAVAILABLE", "Redis 限流脚本返回格式异常");
		}
		const allowed = Number(rawResult[0]) === 1;
		const remaining = Math.max(0, Math.floor(Number(rawResult[1]) || 0));
		const retryAfterSeconds = Math.max(1, Math.ceil(Number(rawResult[2]) || 1));
		if (allowed) {
			return {
				allowed: true,
				limit: this.capacity,
				remaining,
			};
		}
		return {
			allowed: false,
			limit: this.capacity,
			remaining: 0,
			retryAfterSeconds,
		};
	}
}
