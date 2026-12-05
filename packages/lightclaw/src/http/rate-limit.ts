import { TokenBucketLimiter } from "../concurrency/rate-limiter.js";

export interface HttpRateLimitDecision {
	allowed: boolean;
	limit: number;
	remaining: number;
	retryAfterSeconds?: number;
}

export interface HttpUserRateLimiter {
	consume(userId: string): Promise<HttpRateLimitDecision> | HttpRateLimitDecision;
}

export interface InMemoryUserRateLimiterOptions {
	capacity: number;
	refillPerSecond: number;
	maxUsers?: number;
	now?: () => number;
}

interface BucketEntry {
	limiter: TokenBucketLimiter;
	lastSeenAt: number;
}

/** 单实例按 user_id 维度限流器（复用 TokenBucketLimiter，接口兼容多实例 Redis 限流扩展）。 */
export class InMemoryUserRateLimiter implements HttpUserRateLimiter {
	private readonly capacity: number;
	private readonly refillPerSecond: number;
	private readonly maxUsers: number;
	private readonly now: () => number;
	private readonly buckets = new Map<string, BucketEntry>();

	constructor(options: InMemoryUserRateLimiterOptions) {
		if (!Number.isFinite(options.capacity) || options.capacity <= 0) {
			throw new Error("InMemoryUserRateLimiter capacity 必须大于 0");
		}
		if (!Number.isFinite(options.refillPerSecond) || options.refillPerSecond <= 0) {
			throw new Error("InMemoryUserRateLimiter refillPerSecond 必须大于 0");
		}
		this.capacity = options.capacity;
		this.refillPerSecond = options.refillPerSecond;
		this.maxUsers = Math.max(16, Math.trunc(options.maxUsers ?? 4096));
		this.now = options.now ?? Date.now;
	}

	private getOrCreate(userId: string): BucketEntry {
		const existing = this.buckets.get(userId);
		const currentMs = this.now();
		if (existing) {
			existing.lastSeenAt = currentMs;
			return existing;
		}
		if (this.buckets.size >= this.maxUsers) {
			let oldestKey: string | undefined;
			let oldestTime = Number.POSITIVE_INFINITY;
			for (const [key, entry] of this.buckets) {
				if (entry.lastSeenAt < oldestTime) {
					oldestTime = entry.lastSeenAt;
					oldestKey = key;
				}
			}
			if (oldestKey !== undefined) {
				this.buckets.delete(oldestKey);
			}
		}
		const created: BucketEntry = {
			limiter: new TokenBucketLimiter({
				capacity: this.capacity,
				refillPerSecond: this.refillPerSecond,
				now: this.now,
			}),
			lastSeenAt: currentMs,
		};
		this.buckets.set(userId, created);
		return created;
	}

	consume(userId: string): HttpRateLimitDecision {
		const entry = this.getOrCreate(userId);
		const allowed = entry.limiter.tryAcquire(1);
		const available = Math.max(0, entry.limiter.availableTokens());
		if (allowed) {
			return {
				allowed: true,
				limit: this.capacity,
				remaining: Math.floor(available),
			};
		}
		const deficit = Math.max(0.001, 1 - available);
		const retryAfterSeconds = Math.max(1, Math.ceil(deficit / this.refillPerSecond));
		return {
			allowed: false,
			limit: this.capacity,
			remaining: 0,
			retryAfterSeconds,
		};
	}
}
