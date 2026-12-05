export type RunPriority = "high" | "normal";

export interface GlobalSchedulerOptions {
	maxConcurrentRuns?: number;
	maxWaitingRuns?: number;
	acquireTimeoutMs?: number;
	now?: () => number;
}

export interface SchedulerAcquireOptions {
	channelId: string;
	priority?: RunPriority;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface SchedulerLease {
	waitMs: number;
	release: () => void;
}

export interface SchedulerSnapshot {
	active: number;
	waiting: number;
	maxConcurrent: number;
	maxWaiting: number;
	totalAcquired: number;
	totalRejected: number;
	totalTimedOut: number;
	totalCancelled: number;
}

interface SchedulerWaiter {
	channelId: string;
	priority: RunPriority;
	enqueuedAt: number;
	resolve: (lease: SchedulerLease) => void;
	reject: (error: Error) => void;
	timer?: NodeJS.Timeout;
	cleanupAbort?: () => void;
	settled: boolean;
}

export class GlobalRunScheduler {
	private readonly maxConcurrent: number;
	private readonly maxWaiting: number;
	private readonly defaultTimeoutMs: number;
	private readonly now: () => number;

	private active = 0;
	private waiting = 0;
	private closed = false;

	private readonly highLane: SchedulerWaiter[] = [];
	private readonly normalByChannel = new Map<string, SchedulerWaiter[]>();
	private readonly channelOrder: string[] = [];
	private roundRobinCursor = 0;

	private totalAcquired = 0;
	private totalRejected = 0;
	private totalTimedOut = 0;
	private totalCancelled = 0;

	constructor(options: GlobalSchedulerOptions = {}) {
		this.maxConcurrent = options.maxConcurrentRuns ?? 4;
		this.maxWaiting = options.maxWaitingRuns ?? 64;
		this.defaultTimeoutMs = options.acquireTimeoutMs ?? 60_000;
		this.now = options.now ?? Date.now;
		if (!Number.isSafeInteger(this.maxConcurrent) || this.maxConcurrent < 1) {
			throw new Error("maxConcurrentRuns 必须是正整数");
		}
		if (!Number.isSafeInteger(this.maxWaiting) || this.maxWaiting < 0) {
			throw new Error("maxWaitingRuns 必须是非负整数");
		}
		if (!Number.isSafeInteger(this.defaultTimeoutMs) || this.defaultTimeoutMs < 1) {
			throw new Error("acquireTimeoutMs 必须是正整数");
		}
	}

	private createLease(enqueuedAt: number): SchedulerLease {
		let released = false;
		const waitMs = Math.max(0, this.now() - enqueuedAt);
		return {
			waitMs,
			release: () => {
				if (released) return;
				released = true;
				this.active = Math.max(0, this.active - 1);
				this.dispatchNext();
			},
		};
	}

	private removeWaiter(waiter: SchedulerWaiter): void {
		if (waiter.timer) clearTimeout(waiter.timer);
		waiter.cleanupAbort?.();
		if (waiter.priority === "high") {
			const idx = this.highLane.indexOf(waiter);
			if (idx >= 0) {
				this.highLane.splice(idx, 1);
				this.waiting = Math.max(0, this.waiting - 1);
			}
			return;
		}
		const bucket = this.normalByChannel.get(waiter.channelId);
		if (!bucket) return;
		const idx = bucket.indexOf(waiter);
		if (idx >= 0) {
			bucket.splice(idx, 1);
			this.waiting = Math.max(0, this.waiting - 1);
		}
		if (bucket.length === 0) {
			this.normalByChannel.delete(waiter.channelId);
			const orderIdx = this.channelOrder.indexOf(waiter.channelId);
			if (orderIdx >= 0) {
				this.channelOrder.splice(orderIdx, 1);
				if (this.channelOrder.length === 0) this.roundRobinCursor = 0;
				else if (orderIdx < this.roundRobinCursor) this.roundRobinCursor--;
				else if (this.roundRobinCursor >= this.channelOrder.length) this.roundRobinCursor = 0;
			}
		}
	}

	private shiftNextWaiter(): SchedulerWaiter | undefined {
		while (this.highLane.length > 0) {
			const candidate = this.highLane.shift()!;
			this.waiting = Math.max(0, this.waiting - 1);
			if (candidate.timer) clearTimeout(candidate.timer);
			candidate.cleanupAbort?.();
			if (!candidate.settled) return candidate;
		}

		while (this.channelOrder.length > 0) {
			if (this.roundRobinCursor >= this.channelOrder.length) this.roundRobinCursor = 0;
			const channelId = this.channelOrder[this.roundRobinCursor];
			const bucket = this.normalByChannel.get(channelId);
			if (!bucket || bucket.length === 0) {
				this.normalByChannel.delete(channelId);
				this.channelOrder.splice(this.roundRobinCursor, 1);
				continue;
			}
			const candidate = bucket.shift()!;
			this.waiting = Math.max(0, this.waiting - 1);
			if (candidate.timer) clearTimeout(candidate.timer);
			candidate.cleanupAbort?.();
			if (bucket.length === 0) {
				this.normalByChannel.delete(channelId);
				this.channelOrder.splice(this.roundRobinCursor, 1);
				if (this.roundRobinCursor >= this.channelOrder.length) this.roundRobinCursor = 0;
			} else {
				this.roundRobinCursor = (this.roundRobinCursor + 1) % this.channelOrder.length;
			}
			if (!candidate.settled) return candidate;
		}
		return undefined;
	}

	private dispatchNext(): void {
		while (!this.closed && this.active < this.maxConcurrent) {
			const next = this.shiftNextWaiter();
			if (!next) break;
			next.settled = true;
			this.active++;
			this.totalAcquired++;
			next.resolve(this.createLease(next.enqueuedAt));
		}
	}

	async acquire(options: SchedulerAcquireOptions): Promise<SchedulerLease> {
		if (this.closed) {
			this.totalRejected++;
			throw new Error("全局调度器已关闭");
		}
		if (options.signal?.aborted) {
			this.totalCancelled++;
			throw new Error("任务在排队前已取消");
		}
		const enqueuedAt = this.now();
		if (this.active < this.maxConcurrent && this.waiting === 0) {
			this.active++;
			this.totalAcquired++;
			return this.createLease(enqueuedAt);
		}
		if (this.waiting >= this.maxWaiting) {
			this.totalRejected++;
			throw new Error(`全局执行等待队列已满（${this.maxWaiting}），请稍后重试`);
		}

		const priority = options.priority ?? "normal";
		const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

		return await new Promise<SchedulerLease>((resolve, reject) => {
			const waiter: SchedulerWaiter = {
				channelId: options.channelId,
				priority,
				enqueuedAt,
				resolve,
				reject,
				settled: false,
			};

			waiter.timer = setTimeout(() => {
				if (waiter.settled) return;
				waiter.settled = true;
				this.removeWaiter(waiter);
				this.totalTimedOut++;
				reject(new Error(`全局执行调度等待超时（${timeoutMs}ms）`));
			}, timeoutMs);
			waiter.timer.unref();

			if (options.signal) {
				const onAbort = () => {
					if (waiter.settled) return;
					waiter.settled = true;
					this.removeWaiter(waiter);
					this.totalCancelled++;
					reject(new Error("任务在全局调度排队期间已取消"));
				};
				options.signal.addEventListener("abort", onAbort, { once: true });
				waiter.cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
			}

			if (priority === "high") {
				this.highLane.push(waiter);
			} else {
				let bucket = this.normalByChannel.get(options.channelId);
				if (!bucket) {
					bucket = [];
					this.normalByChannel.set(options.channelId, bucket);
					this.channelOrder.push(options.channelId);
				}
				bucket.push(waiter);
			}
			this.waiting++;
			this.dispatchNext();
		});
	}

	snapshot(): SchedulerSnapshot {
		return {
			active: this.active,
			waiting: this.waiting,
			maxConcurrent: this.maxConcurrent,
			maxWaiting: this.maxWaiting,
			totalAcquired: this.totalAcquired,
			totalRejected: this.totalRejected,
			totalTimedOut: this.totalTimedOut,
			totalCancelled: this.totalCancelled,
		};
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		while (this.highLane.length > 0) {
			const waiter = this.highLane.shift()!;
			if (!waiter.settled) {
				waiter.settled = true;
				if (waiter.timer) clearTimeout(waiter.timer);
				waiter.cleanupAbort?.();
				waiter.reject(new Error("全局调度器已关闭"));
			}
		}
		for (const bucket of this.normalByChannel.values()) {
			for (const waiter of bucket) {
				if (!waiter.settled) {
					waiter.settled = true;
					if (waiter.timer) clearTimeout(waiter.timer);
					waiter.cleanupAbort?.();
					waiter.reject(new Error("全局调度器已关闭"));
				}
			}
		}
		this.normalByChannel.clear();
		this.channelOrder.length = 0;
		this.waiting = 0;
	}
}
