import { randomUUID } from "node:crypto";
import { StaleFencingTokenError } from "../storage/session-repository.js";
import type { RedisEvalClientLike } from "./client.js";

export const REDIS_SESSION_LOCK_ACQUIRE_SCRIPT = `-- lightclaw:session_lock:acquire
-- KEYS[1] = lockKey, KEYS[2] = fenceKey
-- ARGV[1] = owner, ARGV[2] = ttlMs, ARGV[3] = minFence, ARGV[4] = fenceTtlMs
if redis.call("SET", KEYS[1], ARGV[1], "PX", ARGV[2], "NX") then
  local current = tonumber(redis.call("GET", KEYS[2]) or "0")
  local minFence = tonumber(ARGV[3]) or 0
  local nextFence = math.max(current, minFence) + 1
  redis.call("SET", KEYS[2], tostring(nextFence), "PX", ARGV[4])
  return nextFence
end
return 0`;

export const REDIS_SESSION_LOCK_RENEW_SCRIPT = `-- lightclaw:session_lock:renew
-- KEYS[1] = lockKey
-- ARGV[1] = owner, ARGV[2] = ttlMs
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
return 0`;

export const REDIS_SESSION_LOCK_RELEASE_SCRIPT = `-- lightclaw:session_lock:release
-- KEYS[1] = lockKey
-- ARGV[1] = owner
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0`;

export class SessionLockTimeoutError extends Error {
	constructor(
		readonly sessionId: string,
		readonly waitTimeoutMs: number,
	) {
		super(`等待会话 ${sessionId} 执行锁超时（>${waitTimeoutMs}ms），请稍后重试`);
		this.name = "SessionLockTimeoutError";
	}
}

export class SessionLockUnavailableError extends Error {
	constructor(message = "Redis 会话锁服务不可用") {
		super(message);
		this.name = "SessionLockUnavailableError";
	}
}

export class SessionLockAbortedError extends Error {
	constructor(readonly sessionId: string) {
		super(`等待会话 ${sessionId} 执行锁期间请求已取消`);
		this.name = "SessionLockAbortedError";
	}
}

export interface SessionLockAcquireOptions {
	sessionId: string;
	signal?: AbortSignal;
	minFencingToken?: number;
	waitTimeoutMs?: number;
	onLeaseLost?: (reason: string) => void;
}

export interface SessionLockLease {
	readonly sessionId: string;
	readonly fencingToken?: number;
	readonly lost: boolean;
	assertValid(): Promise<void>;
	release(): Promise<void>;
}

export interface SessionLockProvider {
	readonly distributed: boolean;
	acquire(options: SessionLockAcquireOptions): Promise<SessionLockLease>;
	tryAcquire(options: Omit<SessionLockAcquireOptions, "waitTimeoutMs">): Promise<SessionLockLease | undefined>;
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

interface MemoryWaiter {
	settled: boolean;
	resolve: (lease: SessionLockLease) => void;
	reject: (error: Error) => void;
}

/** 单实例进程内会话互斥锁（提供与分布式锁一致的 SessionLockProvider 接口与超时语义）。 */
export class InMemorySessionLock implements SessionLockProvider {
	readonly distributed = false as const;
	private readonly defaultWaitTimeoutMs: number;
	private readonly heldSessions = new Set<string>();
	private readonly waiters = new Map<string, MemoryWaiter[]>();

	constructor(options: { waitTimeoutMs?: number } = {}) {
		this.defaultWaitTimeoutMs = options.waitTimeoutMs ?? 300_000;
	}

	private createLease(sessionId: string): SessionLockLease {
		let released = false;
		return {
			sessionId,
			lost: false,
			assertValid: async () => {},
			release: async () => {
				if (released) return;
				released = true;
				this.handOff(sessionId);
			},
		};
	}

	private handOff(sessionId: string): void {
		const queue = this.waiters.get(sessionId);
		while (queue && queue.length > 0) {
			const next = queue.shift()!;
			if (next.settled) continue;
			next.settled = true;
			if (queue.length === 0) this.waiters.delete(sessionId);
			next.resolve(this.createLease(sessionId));
			return;
		}
		this.waiters.delete(sessionId);
		this.heldSessions.delete(sessionId);
	}

	async tryAcquire(options: Omit<SessionLockAcquireOptions, "waitTimeoutMs">): Promise<SessionLockLease | undefined> {
		if (options.signal?.aborted) {
			throw new SessionLockAbortedError(options.sessionId);
		}
		if (this.heldSessions.has(options.sessionId)) {
			return undefined;
		}
		this.heldSessions.add(options.sessionId);
		return this.createLease(options.sessionId);
	}

	async acquire(options: SessionLockAcquireOptions): Promise<SessionLockLease> {
		const immediate = await this.tryAcquire(options);
		if (immediate) return immediate;

		const waitMs = Math.max(0, options.waitTimeoutMs ?? this.defaultWaitTimeoutMs);
		if (waitMs === 0) {
			throw new SessionLockTimeoutError(options.sessionId, 0);
		}

		return await new Promise<SessionLockLease>((resolve, reject) => {
			const waiter: MemoryWaiter = { settled: false, resolve, reject };
			const list = this.waiters.get(options.sessionId) ?? [];
			list.push(waiter);
			this.waiters.set(options.sessionId, list);

			const cleanup = () => {
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
			};
			waiter.resolve = (lease) => {
				cleanup();
				resolve(lease);
			};
			waiter.reject = (error) => {
				cleanup();
				reject(error);
			};

			const onAbort = () => {
				if (waiter.settled) return;
				waiter.settled = true;
				cleanup();
				reject(new SessionLockAbortedError(options.sessionId));
			};
			options.signal?.addEventListener("abort", onAbort, { once: true });

			const timer = setTimeout(() => {
				if (waiter.settled) return;
				waiter.settled = true;
				cleanup();
				reject(new SessionLockTimeoutError(options.sessionId, waitMs));
			}, waitMs);
			timer.unref();
		});
	}
}

export type SessionLockEvent = "acquired" | "timeout" | "error" | "lost";

export interface RedisSessionLockOptions {
	client: RedisEvalClientLike;
	keyPrefix?: string;
	ttlMs?: number;
	waitTimeoutMs?: number;
	renewIntervalMs?: number;
	fenceTtlMs?: number;
	ownerPrefix?: string;
	onEvent?: (event: SessionLockEvent) => void;
}

/**
 * 基于 Redis Lua 的多实例分布式会话锁：
 * - 获取：SET NX PX + 单调递增 fencing token（兼容 minFencingToken 下界）
 * - 续租：GET == owner 原子比较后 PEXPIRE，失败立即触发 onLeaseLost 中止执行
 * - 释放：GET == owner 原子比较后 DEL，禁止误删他实例锁
 */
export class RedisSessionLock implements SessionLockProvider {
	readonly distributed = true as const;
	private readonly client: RedisEvalClientLike;
	private readonly keyPrefix: string;
	private readonly ttlMs: number;
	private readonly defaultWaitTimeoutMs: number;
	private readonly renewIntervalMs: number;
	private readonly fenceTtlMs: number;
	private readonly ownerPrefix: string;
	private readonly onEvent?: (event: SessionLockEvent) => void;

	constructor(options: RedisSessionLockOptions) {
		this.client = options.client;
		this.keyPrefix = options.keyPrefix ?? "lightclaw:lock:session:";
		this.ttlMs = Math.max(200, Math.trunc(options.ttlMs ?? 30_000));
		this.defaultWaitTimeoutMs = Math.max(0, Math.trunc(options.waitTimeoutMs ?? 10_000));
		this.renewIntervalMs = Math.max(
			50,
			Math.min(Math.floor(this.ttlMs / 2), Math.trunc(options.renewIntervalMs ?? Math.floor(this.ttlMs / 3))),
		);
		this.fenceTtlMs = Math.max(this.ttlMs, Math.trunc(options.fenceTtlMs ?? 7 * 86_400_000));
		this.ownerPrefix = options.ownerPrefix?.trim() || "node";
		this.onEvent = options.onEvent;
	}

	private lockKey(sessionId: string): string {
		return `${this.keyPrefix}${sessionId}`;
	}

	private fenceKey(sessionId: string): string {
		return `${this.keyPrefix}fence:${sessionId}`;
	}

	async tryAcquire(options: Omit<SessionLockAcquireOptions, "waitTimeoutMs">): Promise<SessionLockLease | undefined> {
		if (options.signal?.aborted) {
			throw new SessionLockAbortedError(options.sessionId);
		}
		const lockKey = this.lockKey(options.sessionId);
		const fenceKey = this.fenceKey(options.sessionId);
		const owner = `${this.ownerPrefix}:${randomUUID()}`;
		const minFence = Math.max(0, Math.trunc(options.minFencingToken ?? 0));

		let rawResult: unknown;
		try {
			rawResult = await this.client.eval(
				REDIS_SESSION_LOCK_ACQUIRE_SCRIPT,
				2,
				lockKey,
				fenceKey,
				owner,
				this.ttlMs,
				minFence,
				this.fenceTtlMs,
			);
		} catch (error) {
			this.onEvent?.("error");
			throw new SessionLockUnavailableError(
				`Redis 获取会话锁失败：${error instanceof Error ? error.message : String(error)}`,
			);
		}

		const fencingToken = Number(rawResult);
		if (!Number.isSafeInteger(fencingToken) || fencingToken <= 0) {
			return undefined;
		}
		this.onEvent?.("acquired");

		let lost = false;
		let released = false;
		let renewInFlight = false;

		const markLost = (reason: string) => {
			if (lost || released) return;
			lost = true;
			clearInterval(renewTimer);
			this.onEvent?.("lost");
			options.onLeaseLost?.(reason);
		};

		const renewTimer = setInterval(() => {
			if (lost || released || renewInFlight) return;
			renewInFlight = true;
			void this.client
				.eval(REDIS_SESSION_LOCK_RENEW_SCRIPT, 1, lockKey, owner, this.ttlMs)
				.then((renewed) => {
					if (!released && Number(renewed) !== 1) {
						markLost("Redis 锁续租返回 0（锁已过期或被其他实例接管）");
					}
				})
				.catch((error) => {
					if (!released) {
						markLost(`Redis 锁续租失败：${error instanceof Error ? error.message : String(error)}`);
					}
				})
				.finally(() => {
					renewInFlight = false;
				});
		}, this.renewIntervalMs);
		renewTimer.unref();

		const lease: SessionLockLease = {
			sessionId: options.sessionId,
			fencingToken,
			get lost() {
				return lost;
			},
			assertValid: async () => {
				if (lost) {
					throw new StaleFencingTokenError(options.sessionId, fencingToken, fencingToken + 1);
				}
				let holder: string | null;
				try {
					holder = await this.client.get(lockKey);
				} catch (error) {
					this.onEvent?.("error");
					throw new SessionLockUnavailableError(
						`Redis 校验会话锁失败：${error instanceof Error ? error.message : String(error)}`,
					);
				}
				if (holder !== owner) {
					markLost(`锁持有者已变更（holder=${holder ?? "none"}）`);
					throw new StaleFencingTokenError(options.sessionId, fencingToken, fencingToken + 1);
				}
			},
			release: async () => {
				if (released) return;
				released = true;
				clearInterval(renewTimer);
				if (lost) return;
				try {
					await this.client.eval(REDIS_SESSION_LOCK_RELEASE_SCRIPT, 1, lockKey, owner);
				} catch {
					// Best-effort cleanup; lock TTL will expire cleanly if Redis is transiently unreachable.
				}
			},
		};

		return lease;
	}

	async acquire(options: SessionLockAcquireOptions): Promise<SessionLockLease> {
		const waitMs = Math.max(0, Math.trunc(options.waitTimeoutMs ?? this.defaultWaitTimeoutMs));
		const deadline = Date.now() + waitMs;
		let delayMs = 25;

		while (true) {
			const lease = await this.tryAcquire(options);
			if (lease) return lease;

			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) {
				this.onEvent?.("timeout");
				throw new SessionLockTimeoutError(options.sessionId, waitMs);
			}
			const jitter = Math.floor(Math.random() * 15);
			await sleepWithAbort(Math.min(delayMs + jitter, remainingMs), options.signal);
			if (options.signal?.aborted) {
				throw new SessionLockAbortedError(options.sessionId);
			}
			delayMs = Math.min(250, delayMs * 2);
		}
	}
}
