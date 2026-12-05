import { Redis } from "ioredis";

export interface RedisEvalClientLike {
	eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown>;
	get(key: string): Promise<string | null>;
	del(...keys: string[]): Promise<number>;
	ping(): Promise<string>;
	quit(): Promise<string | undefined>;
	disconnect?(): void;
	readonly status?: string;
}

export interface RedisHealthSnapshot {
	ok: boolean;
	latencyMs?: number;
	status?: string;
	error?: string;
}

/** 创建生产用 Redis 客户端。挂接静默 error 监听防止事件循环未捕获崩溃，命令层按 Fail-Closed 处置。 */
export function createRedisClient(url: string): RedisEvalClientLike {
	const client = new Redis(url, {
		maxRetriesPerRequest: 1,
		connectTimeout: 5_000,
		enableReadyCheck: true,
	});
	client.on("error", () => {});
	return client;
}

export async function checkRedisHealth(client: RedisEvalClientLike): Promise<RedisHealthSnapshot> {
	const startedAt = performance.now();
	try {
		const reply = await client.ping();
		const latencyMs = Number((performance.now() - startedAt).toFixed(2));
		const ok = String(reply).toUpperCase() === "PONG";
		return {
			ok,
			latencyMs,
			...(client.status ? { status: client.status } : {}),
			...(!ok ? { error: `unexpected PING reply: ${String(reply)}` } : {}),
		};
	} catch (error) {
		return {
			ok: false,
			...(client.status ? { status: client.status } : {}),
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
