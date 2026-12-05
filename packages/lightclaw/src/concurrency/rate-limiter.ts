export interface TokenBucketOptions {
	capacity: number;
	refillPerSecond: number;
	now?: () => number;
}

export class TokenBucketLimiter {
	private readonly capacity: number;
	private readonly refillPerSecond: number;
	private readonly now: () => number;
	private tokens: number;
	private lastRefillAt: number;

	constructor(options: TokenBucketOptions) {
		if (!Number.isFinite(options.capacity) || options.capacity <= 0) {
			throw new Error("TokenBucket capacity 必须大于 0");
		}
		if (!Number.isFinite(options.refillPerSecond) || options.refillPerSecond <= 0) {
			throw new Error("TokenBucket refillPerSecond 必须大于 0");
		}
		this.capacity = options.capacity;
		this.refillPerSecond = options.refillPerSecond;
		this.now = options.now ?? Date.now;
		this.tokens = options.capacity;
		this.lastRefillAt = this.now();
	}

	private refill(): void {
		const current = this.now();
		if (current <= this.lastRefillAt) return;
		const elapsedSec = (current - this.lastRefillAt) / 1000;
		this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSecond);
		this.lastRefillAt = current;
	}

	availableTokens(): number {
		this.refill();
		return this.tokens;
	}

	tryAcquire(tokens = 1): boolean {
		if (tokens <= 0) return true;
		if (tokens > this.capacity) return false;
		this.refill();
		if (this.tokens < tokens) return false;
		this.tokens -= tokens;
		return true;
	}

	async acquire(tokens = 1, signal?: AbortSignal, maxWaitMs = 30_000): Promise<void> {
		if (signal?.aborted) throw new Error("令牌桶限流等待已取消");
		if (tokens > this.capacity) {
			throw new Error(`请求令牌数（${tokens}）超过桶容量（${this.capacity}）`);
		}
		const deadline = this.now() + maxWaitMs;
		while (!this.tryAcquire(tokens)) {
			if (signal?.aborted) throw new Error("令牌桶限流等待已取消");
			const remainingMs = deadline - this.now();
			if (remainingMs <= 0) {
				throw new Error(`令牌桶限流等待超时（${maxWaitMs}ms）`);
			}
			const deficit = Math.max(0, tokens - this.tokens);
			const waitMs = Math.min(remainingMs, Math.max(5, Math.ceil((deficit / this.refillPerSecond) * 1000)));
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => {
					cleanup();
					resolve();
				}, waitMs);
				timer.unref();
				const onAbort = () => {
					clearTimeout(timer);
					cleanup();
					reject(new Error("令牌桶限流等待已取消"));
				};
				const cleanup = () => {
					signal?.removeEventListener("abort", onAbort);
				};
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		}
	}
}

export type ProviderCircuitState = "closed" | "open" | "half-open";

export interface ProviderGovernorOptions {
	maxConcurrentPerProvider?: number;
	rpmPerProvider?: number;
	failureThreshold?: number;
	baseCooldownMs?: number;
	maxCooldownMs?: number;
	now?: () => number;
}

export interface CircuitAttemptCheck {
	allowed: boolean;
	state: ProviderCircuitState;
	isProbe: boolean;
	retryAfterMs?: number;
}

export interface ProviderGovernorSnapshot {
	providers: Record<string, { active: number; waiting: number }>;
	circuits: Record<
		string,
		{
			state: ProviderCircuitState;
			failures: number;
			trips: number;
			openUntil: number;
			probeInFlight: boolean;
		}
	>;
}

interface CircuitEntry {
	state: ProviderCircuitState;
	failures: number;
	trips: number;
	openUntil: number;
	probeInFlight: boolean;
}

interface BulkheadWaiter {
	resolve: (release: () => void) => void;
	reject: (error: Error) => void;
	timer?: NodeJS.Timeout;
	cleanupAbort?: () => void;
	settled: boolean;
}

interface ProviderBulkhead {
	active: number;
	waiters: BulkheadWaiter[];
	limiter?: TokenBucketLimiter;
}

export class ProviderGovernor {
	private readonly maxConcurrentPerProvider: number;
	private readonly rpmPerProvider: number | undefined;
	private readonly failureThreshold: number;
	private readonly baseCooldownMs: number;
	private readonly maxCooldownMs: number;
	private readonly now: () => number;

	private readonly bulkheads = new Map<string, ProviderBulkhead>();
	private readonly circuits = new Map<string, CircuitEntry>();

	constructor(options: ProviderGovernorOptions = {}) {
		this.maxConcurrentPerProvider = options.maxConcurrentPerProvider ?? 8;
		this.rpmPerProvider = options.rpmPerProvider;
		this.failureThreshold = options.failureThreshold ?? 2;
		this.baseCooldownMs = options.baseCooldownMs ?? 15_000;
		this.maxCooldownMs = options.maxCooldownMs ?? 120_000;
		this.now = options.now ?? Date.now;
	}

	private getOrCreateCircuit(modelKey: string): CircuitEntry {
		let entry = this.circuits.get(modelKey);
		if (!entry) {
			entry = { state: "closed", failures: 0, trips: 0, openUntil: 0, probeInFlight: false };
			this.circuits.set(modelKey, entry);
		}
		return entry;
	}

	private getOrCreateBulkhead(provider: string): ProviderBulkhead {
		let entry = this.bulkheads.get(provider);
		if (!entry) {
			entry = {
				active: 0,
				waiters: [],
				limiter:
					this.rpmPerProvider !== undefined
						? new TokenBucketLimiter({
								capacity: Math.max(1, this.rpmPerProvider),
								refillPerSecond: this.rpmPerProvider / 60,
								now: this.now,
							})
						: undefined,
			};
			this.bulkheads.set(provider, entry);
		}
		return entry;
	}

	canAttempt(modelKey: string): CircuitAttemptCheck {
		const entry = this.getOrCreateCircuit(modelKey);
		const current = this.now();

		if (entry.state === "closed") {
			return { allowed: true, state: "closed", isProbe: false };
		}

		if (entry.state === "open") {
			if (current < entry.openUntil) {
				return {
					allowed: false,
					state: "open",
					isProbe: false,
					retryAfterMs: entry.openUntil - current,
				};
			}
			entry.state = "half-open";
			entry.probeInFlight = true;
			return { allowed: true, state: "half-open", isProbe: true };
		}

		// half-open: only allow one concurrent probe across all channels
		if (entry.probeInFlight) {
			return { allowed: false, state: "half-open", isProbe: false };
		}
		entry.probeInFlight = true;
		return { allowed: true, state: "half-open", isProbe: true };
	}

	recordSuccess(modelKey: string): void {
		const entry = this.getOrCreateCircuit(modelKey);
		entry.state = "closed";
		entry.failures = 0;
		entry.trips = 0;
		entry.openUntil = 0;
		entry.probeInFlight = false;
	}

	recordFailure(modelKey: string, retryable: boolean): void {
		const entry = this.getOrCreateCircuit(modelKey);
		const wasHalfOpen = entry.state === "half-open";
		entry.probeInFlight = false;

		if (!retryable && !wasHalfOpen) return;

		entry.failures += 1;
		if (wasHalfOpen || entry.failures >= this.failureThreshold) {
			entry.trips += 1;
			entry.state = "open";
			const backoff = Math.min(this.baseCooldownMs * 2 ** (entry.trips - 1), this.maxCooldownMs);
			entry.openUntil = this.now() + backoff;
		}
	}

	async acquireDispatchSlot(provider: string, signal?: AbortSignal, maxWaitMs = 30_000): Promise<() => void> {
		if (signal?.aborted) throw new Error(`Provider ${provider} 并发准入已取消`);
		const bulkhead = this.getOrCreateBulkhead(provider);

		const acquireConcurrency = async (): Promise<() => void> => {
			if (bulkhead.active < this.maxConcurrentPerProvider) {
				bulkhead.active++;
				let released = false;
				return () => {
					if (released) return;
					released = true;
					this.releaseBulkheadSlot(bulkhead);
				};
			}
			return await new Promise<() => void>((resolve, reject) => {
				const waiter: BulkheadWaiter = { resolve, reject, settled: false };
				waiter.timer = setTimeout(() => {
					if (waiter.settled) return;
					waiter.settled = true;
					const idx = bulkhead.waiters.indexOf(waiter);
					if (idx >= 0) bulkhead.waiters.splice(idx, 1);
					waiter.cleanupAbort?.();
					reject(new Error(`Provider ${provider} 并发槽位等待超时（${maxWaitMs}ms）`));
				}, maxWaitMs);
				waiter.timer.unref();
				if (signal) {
					const onAbort = () => {
						if (waiter.settled) return;
						waiter.settled = true;
						if (waiter.timer) clearTimeout(waiter.timer);
						const idx = bulkhead.waiters.indexOf(waiter);
						if (idx >= 0) bulkhead.waiters.splice(idx, 1);
						reject(new Error(`Provider ${provider} 并发等待已取消`));
					};
					signal.addEventListener("abort", onAbort, { once: true });
					waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
				}
				bulkhead.waiters.push(waiter);
			});
		};

		const release = await acquireConcurrency();
		if (bulkhead.limiter) {
			try {
				await bulkhead.limiter.acquire(1, signal, maxWaitMs);
			} catch (error) {
				release();
				throw error;
			}
		}
		return release;
	}

	private releaseBulkheadSlot(bulkhead: ProviderBulkhead): void {
		bulkhead.active = Math.max(0, bulkhead.active - 1);
		while (bulkhead.active < this.maxConcurrentPerProvider && bulkhead.waiters.length > 0) {
			const next = bulkhead.waiters.shift()!;
			if (next.timer) clearTimeout(next.timer);
			next.cleanupAbort?.();
			if (next.settled) continue;
			next.settled = true;
			bulkhead.active++;
			let released = false;
			next.resolve(() => {
				if (released) return;
				released = true;
				this.releaseBulkheadSlot(bulkhead);
			});
			break;
		}
	}

	snapshot(): ProviderGovernorSnapshot {
		const providers: ProviderGovernorSnapshot["providers"] = {};
		for (const [name, entry] of this.bulkheads) {
			providers[name] = { active: entry.active, waiting: entry.waiters.length };
		}
		const circuits: ProviderGovernorSnapshot["circuits"] = {};
		for (const [key, entry] of this.circuits) {
			circuits[key] = { ...entry };
		}
		return { providers, circuits };
	}
}
