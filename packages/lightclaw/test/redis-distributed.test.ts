import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { registerFauxProvider } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { type AgentRunner, createAgentRunner } from "../src/agent.js";
import { loadConfig } from "../src/config.js";
import { HttpApiKeyAuthenticator } from "../src/http/auth.js";
import { buildOpenApiDocument, renderOfflineDocsHtml } from "../src/http/openapi.js";
import { httpChannelIdForSession } from "../src/http/session-service.js";
import { MetricsRegistry } from "../src/ops/metrics.js";
import { OpsHttpServer } from "../src/ops/server.js";
import type { RedisEvalClientLike } from "../src/redis/client.js";
import { RedisUserRateLimiter } from "../src/redis/rate-limiter.js";
import { RedisSessionLock, SessionLockTimeoutError, SessionLockUnavailableError } from "../src/redis/session-lock.js";
import { createLightClawRuntime } from "../src/runtime.js";
import { StaleFencingTokenError } from "../src/storage/session-repository.js";
import { SqliteControlStore, SqliteSessionRepository } from "../src/storage/sqlite-store.js";
import type { ChatTransport } from "../src/transport.js";

const roots: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-redis-dist-"));
	roots.push(root);
	return root;
}

function passiveHttpTransport(): ChatTransport {
	return {
		kind: "http",
		connectionStatus: () => "connected",
		start: async () => {},
		stop: async () => {},
		getUser: (id) => ({ id, userName: id, displayName: id }),
		getChannel: (id) => ({ id, name: id }),
		getAllUsers: () => [],
		getAllChannels: () => [],
		postMessage: async () => "m",
		updateMessage: async () => {},
		deleteMessage: async () => {},
		postInThread: async () => "t",
		uploadFile: async () => {},
		logBotResponse: () => {},
		enqueueEvent: () => false,
	};
}

class FakeRedisClient implements RedisEvalClientLike {
	private readonly strings = new Map<string, { value: string; expiresAt: number }>();
	private readonly buckets = new Map<string, { tokens: number; ts: number; expiresAt: number }>();
	private clockOffsetMs = 0;
	down = false;
	rejectNextRenewCount = 0;

	constructor(private readonly baseTimeMs?: number) {}

	now(): number {
		return (this.baseTimeMs ?? Date.now()) + this.clockOffsetMs;
	}

	advance(ms: number): void {
		this.clockOffsetMs += ms;
	}

	private purgeExpiredString(key: string): void {
		const entry = this.strings.get(key);
		if (entry && entry.expiresAt <= this.now()) {
			this.strings.delete(key);
		}
	}

	setRaw(key: string, value: string, ttlMs = 60_000): void {
		this.strings.set(key, { value, expiresAt: this.now() + ttlMs });
	}

	flushAll(): void {
		this.strings.clear();
		this.buckets.clear();
	}

	async ping(): Promise<string> {
		if (this.down) throw new Error("ECONNREFUSED redis unreachable");
		return "PONG";
	}

	async get(key: string): Promise<string | null> {
		if (this.down) throw new Error("ECONNREFUSED redis unreachable");
		this.purgeExpiredString(key);
		return this.strings.get(key)?.value ?? null;
	}

	async del(...keys: string[]): Promise<number> {
		if (this.down) throw new Error("ECONNREFUSED redis unreachable");
		let deleted = 0;
		for (const key of keys) {
			if (this.strings.delete(key)) deleted += 1;
			if (this.buckets.delete(key)) deleted += 1;
		}
		return deleted;
	}

	async eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown> {
		if (this.down) throw new Error("ECONNREFUSED redis unreachable");
		const keys = args.slice(0, numkeys).map(String);
		const argv = args.slice(numkeys);
		const nowMs = this.now();

		if (script.includes("lightclaw:session_lock:acquire")) {
			const [lockKey, fenceKey] = keys;
			const owner = String(argv[0]);
			const ttlMs = Number(argv[1]);
			const minFence = Number(argv[2]) || 0;
			const fenceTtlMs = Number(argv[3]) || 86_400_000;
			this.purgeExpiredString(lockKey);
			this.purgeExpiredString(fenceKey);
			if (this.strings.has(lockKey)) return 0;
			this.strings.set(lockKey, { value: owner, expiresAt: nowMs + ttlMs });
			const current = Number(this.strings.get(fenceKey)?.value ?? "0") || 0;
			const nextFence = Math.max(current, minFence) + 1;
			this.strings.set(fenceKey, { value: String(nextFence), expiresAt: nowMs + fenceTtlMs });
			return nextFence;
		}

		if (script.includes("lightclaw:session_lock:renew")) {
			if (this.rejectNextRenewCount > 0) {
				this.rejectNextRenewCount -= 1;
				return 0;
			}
			const [lockKey] = keys;
			const owner = String(argv[0]);
			const ttlMs = Number(argv[1]);
			this.purgeExpiredString(lockKey);
			const entry = this.strings.get(lockKey);
			if (entry && entry.value === owner) {
				entry.expiresAt = nowMs + ttlMs;
				return 1;
			}
			return 0;
		}

		if (script.includes("lightclaw:session_lock:release")) {
			const [lockKey] = keys;
			const owner = String(argv[0]);
			this.purgeExpiredString(lockKey);
			const entry = this.strings.get(lockKey);
			if (entry && entry.value === owner) {
				this.strings.delete(lockKey);
				return 1;
			}
			return 0;
		}

		if (script.includes("lightclaw:rate_limit:token_bucket")) {
			const [bucketKey] = keys;
			const cap = Number(argv[0]);
			const rate = Number(argv[1]);
			const existing = this.buckets.get(bucketKey);
			let tokens: number;
			let lastTs: number;
			if (!existing || existing.expiresAt <= nowMs) {
				tokens = cap;
				lastTs = nowMs;
			} else {
				const elapsedSec = Math.max(0, (nowMs - existing.ts) / 1000);
				tokens = Math.min(cap, existing.tokens + elapsedSec * rate);
				lastTs = nowMs;
			}

			let allowed = 0;
			let retryAfterSec = 0;
			if (tokens >= 1) {
				allowed = 1;
				tokens -= 1;
			} else {
				const deficit = Math.max(0.001, 1 - tokens);
				retryAfterSec = Math.max(1, Math.ceil(deficit / rate));
			}

			const ttlMs = Math.max(60_000, Math.ceil((cap / rate) * 2000));
			this.buckets.set(bucketKey, { tokens, ts: lastTs, expiresAt: nowMs + ttlMs });
			return [allowed, Math.max(0, Math.floor(tokens)), retryAfterSec];
		}

		throw new Error(`Unsupported Lua script in FakeRedisClient: ${script.slice(0, 60)}`);
	}

	async quit(): Promise<string> {
		return "OK";
	}
}

function createIsolatedRunnerHooks() {
	const runners = new Map<string, AgentRunner>();
	return {
		runners,
		createRunner: (
			sandbox: Parameters<typeof createAgentRunner>[0],
			channel: string,
			directory: string,
			config: Parameters<typeof createAgentRunner>[3],
			goals: Parameters<typeof createAgentRunner>[4],
			overrides: Parameters<typeof createAgentRunner>[5],
		) => {
			const key = resolve(directory);
			const cached = runners.get(key);
			if (cached) return cached;
			const created = createAgentRunner(sandbox, channel, directory, config, goals, overrides);
			runners.set(key, created);
			return created;
		},
		releaseRunner: (directory: string) => {
			const key = resolve(directory);
			const cached = runners.get(key);
			if (!cached) return;
			cached.dispose();
			runners.delete(key);
		},
	};
}

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()!();
	}
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("RedisSessionLock 分布式锁、fencing token、续租失败中止与超时/不可用故障隔离", () => {
	it("支持单调递增 fencing token、minFencingToken 兜底、比较后释放与有界等待超时/不可用异常", async () => {
		const redis = new FakeRedisClient();
		const events: string[] = [];
		const lockA = new RedisSessionLock({
			client: redis,
			ttlMs: 500,
			waitTimeoutMs: 120,
			ownerPrefix: "app-a",
			onEvent: (ev) => events.push(ev),
		});
		const lockB = new RedisSessionLock({
			client: redis,
			ttlMs: 500,
			waitTimeoutMs: 120,
			ownerPrefix: "app-b",
			onEvent: (ev) => events.push(ev),
		});

		const lease1 = await lockA.acquire({ sessionId: "s-1" });
		expect(lease1.fencingToken).toBe(1);

		// app-a 持有期间，app-b 有界等待超时抛出 SessionLockTimeoutError
		await expect(lockB.acquire({ sessionId: "s-1", waitTimeoutMs: 80 })).rejects.toThrow(SessionLockTimeoutError);

		// app-b 传入不存在 owner 不能误删 app-a 的锁（模拟锁过期后被 app-b 抢走）
		redis.setRaw("lightclaw:lock:session:s-1", "other-owner", 5_000);
		await expect(lease1.assertValid()).rejects.toThrow(StaleFencingTokenError);
		await lease1.release();
		// app-a release 不应删掉 other-owner 的锁
		expect(await redis.get("lightclaw:lock:session:s-1")).toBe("other-owner");

		// 清空锁后，即便 Redis 重启丢失 fence key，传入 minFencingToken=10 也能保证下一任 token > 10
		redis.flushAll();
		const lease2 = await lockB.acquire({ sessionId: "s-1", minFencingToken: 10 });
		expect(lease2.fencingToken).toBe(11);
		await lease2.release();

		// Redis 故障时 Fail-Closed 抛 SessionLockUnavailableError
		redis.down = true;
		await expect(lockA.acquire({ sessionId: "s-1" })).rejects.toThrow(SessionLockUnavailableError);
		expect(events).toEqual(expect.arrayContaining(["acquired", "timeout", "lost", "error"]));
	});

	it("后台续租心跳失败时立即触发 onLeaseLost 并标记 lease.lost", async () => {
		const redis = new FakeRedisClient();
		const lock = new RedisSessionLock({
			client: redis,
			ttlMs: 300,
			renewIntervalMs: 60,
			waitTimeoutMs: 300,
		});

		let lostReason: string | undefined;
		const lease = await lock.acquire({
			sessionId: "s-renew",
			onLeaseLost: (reason) => {
				lostReason = reason;
			},
		});
		expect(lease.lost).toBe(false);

		redis.rejectNextRenewCount = 1;
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));

		expect(lease.lost).toBe(true);
		expect(lostReason).toBeTruthy();
		await expect(lease.assertValid()).rejects.toThrow(StaleFencingTokenError);
		await lease.release();
	});
});

describe("RedisUserRateLimiter 多实例共享限流与 Fail-Closed", () => {
	it("两个 OpsHttpServer 实例共享同一个用户令牌桶配额，超限跨实例返回 429 与 Retry-After，Redis 宕机返回 503", async () => {
		const root = tempRoot();
		const redis = new FakeRedisClient(1_765_000_000_000);
		const sharedStore = new SqliteControlStore(":memory:");
		const sharedRepo = new SqliteSessionRepository(sharedStore);
		await sharedRepo.init();
		cleanups.push(() => sharedStore.close());

		const createServerWithSharedRedis = async (instanceId: string) => {
			const rt = await createLightClawRuntime({
				config: loadConfig({
					LIGHTCLAW_TRANSPORT: "http",
					LIGHTCLAW_INSTANCE_ID: instanceId,
					LIGHTCLAW_CONTROL_DIR: join(root, instanceId),
					LIGHTCLAW_DB_DRIVER: "sqlite",
					LIGHTCLAW_LLM_MODE: "mock",
					LIGHTCLAW_HTTP_HOST: "127.0.0.1",
					LIGHTCLAW_HTTP_PORT: "0",
					LIGHTCLAW_HTTP_API_KEYS: "lc_alice_shared:alice",
					LIGHTCLAW_SESSION_LOCK_MODE: "redis",
					LIGHTCLAW_RATE_LIMIT_ENABLED: "true",
					LIGHTCLAW_RATE_LIMIT_BACKEND: "redis",
					LIGHTCLAW_RATE_LIMIT_CAPACITY: "5",
					LIGHTCLAW_RATE_LIMIT_REFILL_PER_SEC: "2",
					LIGHTCLAW_REDIS_URL: "redis://127.0.0.1:6379/0",
				}),
				workingDir: join(root, "workspace"),
				sandbox: { type: "host" },
				sessionRepository: sharedRepo,
				redisClient: redis,
				createTransport: passiveHttpTransport,
			});
			cleanups.push(() => rt.shutdown());
			return rt;
		};

		const [rtA, rtB] = await Promise.all([
			createServerWithSharedRedis("app-a"),
			createServerWithSharedRedis("app-b"),
		]);

		// 交替打到实例 A 和 B，总共发 7 次请求（容量为 5）：前 5 次通过，后 2 次跨实例触发 429
		const statuses: Array<{ status: number; instance?: string; retryAfter?: string }> = [];
		for (let i = 0; i < 7; i += 1) {
			const target = i % 2 === 0 ? rtA.opsServer! : rtB.opsServer!;
			const res = await target.handleRequest({
				method: "GET",
				url: "/api/v1/sessions",
				headers: { authorization: "Bearer lc_alice_shared" },
			});
			statuses.push({
				status: res.status,
				instance: res.headers["X-LightClaw-Instance"],
				retryAfter: res.headers["Retry-After"],
			});
		}

		expect(statuses.map((s) => s.status)).toEqual([200, 200, 200, 200, 200, 429, 429]);
		expect(statuses[0].instance).toBe("app-a");
		expect(statuses[1].instance).toBe("app-b");
		expect(statuses[5].retryAfter).toBe("1");

		// 推进 Redis 时间 1 秒：补充 2 个令牌，立刻可在任意实例再消费 2 次
		redis.advance(1_000);
		const afterRefill = await Promise.all([
			rtB.opsServer!.handleRequest({
				method: "GET",
				url: "/api/v1/sessions",
				headers: { authorization: "Bearer lc_alice_shared" },
			}),
			rtA.opsServer!.handleRequest({
				method: "GET",
				url: "/api/v1/sessions",
				headers: { authorization: "Bearer lc_alice_shared" },
			}),
			rtB.opsServer!.handleRequest({
				method: "GET",
				url: "/api/v1/sessions",
				headers: { authorization: "Bearer lc_alice_shared" },
			}),
		]);
		expect(afterRefill.map((r) => r.status)).toEqual([200, 200, 429]);

		// Redis 宕机时 Fail-Closed 返回 503，并在 /readyz 反映 redis.ok = false
		redis.down = true;
		const failClosed = await rtA.opsServer!.handleRequest({
			method: "GET",
			url: "/api/v1/sessions",
			headers: { authorization: "Bearer lc_alice_shared" },
		});
		expect(failClosed.status).toBe(503);
		expect(JSON.parse(failClosed.body).code).toBe("UPSTREAM_UNAVAILABLE");

		const readyDown = await rtA.opsServer!.handleRequest({ method: "GET", url: "/readyz", headers: {} });
		expect(readyDown.status).toBe(503);
		expect(JSON.parse(readyDown.body)).toMatchObject({ ready: false, redis: { ok: false } });
	});

	it("独立使用 RedisUserRateLimiter 与 OpsHttpServer 时支持自定义 metrics 统计", async () => {
		const redis = new FakeRedisClient(1_765_000_000_000);
		const limiter = new RedisUserRateLimiter({ client: redis, capacity: 1, refillPerSecond: 1 });
		const metrics = new MetricsRegistry();
		const server = new OpsHttpServer({
			port: 0,
			metrics,
			getHealth: () => ({ ok: true, detail: { ok: true } }),
			getReady: () => ({ ready: true, detail: { ready: true } }),
			getStatus: () => ({}),
			getMetrics: () => metrics.renderPrometheus(),
			sessionApi: {
				auth: new HttpApiKeyAuthenticator({ lc_k: "alice" }),
				service: {} as never,
				openApiDoc: buildOpenApiDocument(),
				docsHtml: renderOfflineDocsHtml(),
				rateLimiter: limiter,
			},
		});

		const r1 = await server.handleRequest({
			method: "GET",
			url: "/openapi.json",
			headers: {},
		});
		expect(r1.status).toBe(200);
		expect(await limiter.consume("alice")).toMatchObject({ allowed: true, limit: 1, remaining: 0 });
		expect(await limiter.consume("alice")).toMatchObject({ allowed: false, limit: 1, remaining: 0 });
	});
});

describe("双实例 HttpSessionService 协同：跨实例串行、缓存失效重载、续租丢失中止与安全核对", () => {
	it("双实例并发同会话串行递增 seq，交叉路由时通过 fencing token 失效本地缓存并从磁盘重载上下文", async () => {
		const root = tempRoot();
		const workDir = join(root, "workspace");
		const redis = new FakeRedisClient();
		const sharedStore = new SqliteControlStore(":memory:");
		const sharedRepo = new SqliteSessionRepository(sharedStore);
		await sharedRepo.init();
		cleanups.push(() => sharedStore.close());

		const faux = registerFauxProvider({ api: "faux-multi-sync", provider: "faux-multi-sync" });
		cleanups.push(() => faux.unregister());

		const hooksA = createIsolatedRunnerHooks();
		const hooksB = createIsolatedRunnerHooks();

		const startInstance = async (instanceId: string, hooks: ReturnType<typeof createIsolatedRunnerHooks>) => {
			const rt = await createLightClawRuntime({
				config: loadConfig({
					LIGHTCLAW_TRANSPORT: "http",
					LIGHTCLAW_INSTANCE_ID: instanceId,
					LIGHTCLAW_CONTROL_DIR: join(root, `control-${instanceId}`),
					LIGHTCLAW_DB_DRIVER: "sqlite",
					LIGHTCLAW_LLM_MODE: "mock",
					LIGHTCLAW_HTTP_HOST: "127.0.0.1",
					LIGHTCLAW_HTTP_PORT: "0",
					LIGHTCLAW_HTTP_API_KEYS: "lc_alice_multi:alice",
					LIGHTCLAW_SESSION_LOCK_MODE: "redis",
					LIGHTCLAW_SESSION_LOCK_TTL_MS: "5000",
					LIGHTCLAW_SESSION_LOCK_WAIT_MS: "5000",
					LIGHTCLAW_REDIS_URL: "redis://127.0.0.1:6379/0",
				}),
				workingDir: workDir,
				sandbox: { type: "host" },
				sessionRepository: sharedRepo,
				redisClient: redis,
				fauxProvider: faux,
				modelOverride: faux.getModel(),
				createRunner: hooks.createRunner,
				releaseRunner: hooks.releaseRunner,
				createTransport: passiveHttpTransport,
			});
			cleanups.push(() => rt.shutdown());
			return rt;
		};

		const rtA = await startInstance("app-1", hooksA);
		const rtB = await startInstance("app-2", hooksB);

		const created = await rtA.opsServer!.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: "Bearer lc_alice_multi" },
			body: JSON.stringify({ title: "Cross-Instance Session" }),
		});
		expect(created.status).toBe(201);
		const sessionId = (JSON.parse(created.body) as { data: { id: string } }).data.id;
		const channelKey = resolve(join(workDir, httpChannelIdForSession(sessionId)));

		// Turn 1 打到 app-1（hooksA 建立 runner 缓存）
		const t1 = await rtA.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: "Bearer lc_alice_multi", "x-request-id": "req-t1" },
			body: JSON.stringify({ content: "hello turn 1" }),
		});
		expect(t1.status).toBe(200);
		const t1Content = JSON.parse(t1.body).data.assistant_message.content as string;
		expect(t1Content).toContain("[faux turn=1]");
		expect(t1Content).toContain("hello turn 1");
		const cachedRunnerA1 = hooksA.runners.get(channelKey);
		expect(cachedRunnerA1).toBeDefined();

		// Turn 2 打到 app-2（token 推进，app-2 读取 turn 1 磁盘上下文后应回答 turn=2）
		const t2 = await rtB.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: "Bearer lc_alice_multi", "x-request-id": "req-t2" },
			body: JSON.stringify({ content: "hello turn 2" }),
		});
		expect(t2.status).toBe(200);
		const t2Content = JSON.parse(t2.body).data.assistant_message.content as string;
		expect(t2Content).toContain("[faux turn=2]");
		expect(t2Content).toContain("hello turn 2");
		expect((await sharedRepo.getSessionForUser(sessionId, "alice"))?.lastFencingToken).toBe(2);

		// Turn 3 再回到 app-1：app-1 应检测到 lastFencingToken=2 != localToken=1，驱逐旧 runner 并从磁盘重载得到 turn=3！
		const t3 = await rtA.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: "Bearer lc_alice_multi", "x-request-id": "req-t3" },
			body: JSON.stringify({ content: "hello turn 3" }),
		});
		expect(t3.status).toBe(200);
		const t3Content = JSON.parse(t3.body).data.assistant_message.content as string;
		expect(t3Content).toContain("[faux turn=3]");
		expect(t3Content).toContain("hello turn 3");
		expect(hooksA.runners.get(channelKey)).not.toBe(cachedRunnerA1);

		// 同时向 app-1 与 app-2 并发发送同一会话的第 4、5 轮：分布式锁保证串行与 seq=7..10 无缝递增
		const [c4, c5] = await Promise.all([
			rtA.opsServer!.handleRequest({
				method: "POST",
				url: `/api/v1/sessions/${sessionId}/messages`,
				headers: { authorization: "Bearer lc_alice_multi", "x-request-id": "req-t4" },
				body: JSON.stringify({ content: "concurrent A" }),
			}),
			rtB.opsServer!.handleRequest({
				method: "POST",
				url: `/api/v1/sessions/${sessionId}/messages`,
				headers: { authorization: "Bearer lc_alice_multi", "x-request-id": "req-t5" },
				body: JSON.stringify({ content: "concurrent B" }),
			}),
		]);
		expect(c4.status).toBe(200);
		expect(c5.status).toBe(200);

		const history = await rtB.opsServer!.handleRequest({
			method: "GET",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: "Bearer lc_alice_multi" },
		});
		const items = (
			JSON.parse(history.body) as { data: { items: Array<{ seq: number; role: string; content: string }> } }
		).data.items;
		expect(items.map((m) => [m.seq, m.role])).toEqual([
			[1, "user"],
			[2, "assistant"],
			[3, "user"],
			[4, "assistant"],
			[5, "user"],
			[6, "assistant"],
			[7, "user"],
			[8, "assistant"],
			[9, "user"],
			[10, "assistant"],
		]);

		const contextFile = join(workDir, httpChannelIdForSession(sessionId), "context.jsonl");
		const entries = readFileSync(contextFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string })
			.filter((e) => e.type === "message");
		expect(entries).toHaveLength(10);
	});

	it("LIGHTCLAW_DISABLE_RUNNER_CACHE=true 在每次请求结束后主动释放 runner 缓存", async () => {
		const root = tempRoot();
		const workDir = join(root, "workspace");
		const redis = new FakeRedisClient();
		const sharedStore = new SqliteControlStore(":memory:");
		const sharedRepo = new SqliteSessionRepository(sharedStore);
		await sharedRepo.init();
		cleanups.push(() => sharedStore.close());

		const faux = registerFauxProvider({ api: "faux-nocache", provider: "faux-nocache" });
		cleanups.push(() => faux.unregister());
		const hooks = createIsolatedRunnerHooks();

		const rt = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "http",
				LIGHTCLAW_INSTANCE_ID: "nocache-1",
				LIGHTCLAW_CONTROL_DIR: join(root, "control"),
				LIGHTCLAW_DB_DRIVER: "sqlite",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_HTTP_HOST: "127.0.0.1",
				LIGHTCLAW_HTTP_PORT: "0",
				LIGHTCLAW_HTTP_API_KEYS: "lc_alice_nc:alice",
				LIGHTCLAW_SESSION_LOCK_MODE: "redis",
				LIGHTCLAW_DISABLE_RUNNER_CACHE: "true",
				LIGHTCLAW_REDIS_URL: "redis://127.0.0.1:6379/0",
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			sessionRepository: sharedRepo,
			redisClient: redis,
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createRunner: hooks.createRunner,
			releaseRunner: hooks.releaseRunner,
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rt.shutdown());

		const created = await rt.opsServer!.handleRequest({
			method: "POST",
			url: "/api/v1/sessions",
			headers: { authorization: "Bearer lc_alice_nc" },
			body: JSON.stringify({ title: "NoCache" }),
		});
		const sessionId = (JSON.parse(created.body) as { data: { id: string } }).data.id;

		const r1 = await rt.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: "Bearer lc_alice_nc" },
			body: JSON.stringify({ content: "turn one" }),
		});
		expect(r1.status).toBe(200);
		expect(hooks.runners.size).toBe(0);

		const r2 = await rt.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${sessionId}/messages`,
			headers: { authorization: "Bearer lc_alice_nc" },
			body: JSON.stringify({ content: "turn two" }),
		});
		expect(r2.status).toBe(200);
		const r2Content = JSON.parse(r2.body).data.assistant_message.content as string;
		expect(r2Content).toContain("[faux turn=2]");
		expect(r2Content).toContain("turn two");
		expect(hooks.runners.size).toBe(0);
	});

	it("分布式锁续租失败时立即中止慢推理并拒绝写入过期助手消息，新实例启动时跳过仍在持锁的会话", async () => {
		const root = tempRoot();
		const workDir = join(root, "workspace");
		const redis = new FakeRedisClient();
		const sharedStore = new SqliteControlStore(":memory:");
		const sharedRepo = new SqliteSessionRepository(sharedStore);
		await sharedRepo.init();
		cleanups.push(() => sharedStore.close());

		const faux = registerFauxProvider({ api: "faux-abort-lost", provider: "faux-abort-lost" });
		cleanups.push(() => faux.unregister());

		const rtA = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "http",
				LIGHTCLAW_INSTANCE_ID: "app-slow",
				LIGHTCLAW_CONTROL_DIR: join(root, "control-a"),
				LIGHTCLAW_DB_DRIVER: "sqlite",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_FAUX_TTFT_MS: "500",
				LIGHTCLAW_HTTP_HOST: "127.0.0.1",
				LIGHTCLAW_HTTP_PORT: "0",
				LIGHTCLAW_HTTP_API_KEYS: "lc_alice_lost:alice",
				LIGHTCLAW_SESSION_LOCK_MODE: "redis",
				LIGHTCLAW_SESSION_LOCK_TTL_MS: "1000",
				LIGHTCLAW_SESSION_LOCK_WAIT_MS: "200",
				LIGHTCLAW_REDIS_URL: "redis://127.0.0.1:6379/0",
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			sessionRepository: sharedRepo,
			redisClient: redis,
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rtA.shutdown());

		// 会话 1：模拟正在执行中的长推理，在执行期间触发续租失败
		const liveSession = await sharedRepo.createSession({ userId: "alice", title: "Live Locked" });
		// 会话 2：模拟另一台已崩溃节点留下的无锁悬空会话
		const crashedSession = await sharedRepo.createSession({ userId: "alice", title: "Dead Crash" });
		await sharedRepo.appendMessage({
			sessionId: crashedSession.id,
			userId: "alice",
			role: "user",
			content: "crashed dangling",
		});

		// 在另一个活跃实例 B 上对会话 3 持有锁且库内处于悬空 user 态，模拟正在推理中的存活实例
		const inflightSession = await sharedRepo.createSession({ userId: "alice", title: "Inflight On A" });
		await sharedRepo.appendMessage({
			sessionId: inflightSession.id,
			userId: "alice",
			role: "user",
			content: "currently inferring on A",
		});
		const lockA = new RedisSessionLock({ client: redis, ttlMs: 5_000, ownerPrefix: "app-a-live" });
		const liveLease = await lockA.acquire({ sessionId: inflightSession.id });

		// 实例 B 启动核对：只补偿 crashedSession，不得误把 inflightSession 标成 interrupted
		const rtB = await createLightClawRuntime({
			config: loadConfig({
				LIGHTCLAW_TRANSPORT: "http",
				LIGHTCLAW_INSTANCE_ID: "app-reconcile",
				LIGHTCLAW_CONTROL_DIR: join(root, "control-b"),
				LIGHTCLAW_DB_DRIVER: "sqlite",
				LIGHTCLAW_LLM_MODE: "mock",
				LIGHTCLAW_HTTP_HOST: "127.0.0.1",
				LIGHTCLAW_HTTP_PORT: "0",
				LIGHTCLAW_HTTP_API_KEYS: "lc_alice_lost:alice",
				LIGHTCLAW_SESSION_LOCK_MODE: "redis",
				LIGHTCLAW_SESSION_LOCK_TTL_MS: "5000",
				LIGHTCLAW_SESSION_LOCK_WAIT_MS: "200",
				LIGHTCLAW_REDIS_URL: "redis://127.0.0.1:6379/0",
			}),
			workingDir: workDir,
			sandbox: { type: "host" },
			sessionRepository: sharedRepo,
			redisClient: redis,
			fauxProvider: faux,
			modelOverride: faux.getModel(),
			createTransport: passiveHttpTransport,
		});
		cleanups.push(() => rtB.shutdown());

		const crashedMsgs = await sharedRepo.listMessagesForUser(crashedSession.id, "alice");
		expect(crashedMsgs?.items.map((m) => `${m.seq}:${m.role}:${m.stopReason ?? ""}`)).toEqual([
			"1:user:",
			"2:assistant:interrupted",
		]);
		const inflightMsgs = await sharedRepo.listMessagesForUser(inflightSession.id, "alice");
		expect(inflightMsgs?.items.map((m) => `${m.seq}:${m.role}`)).toEqual(["1:user"]);
		await liveLease.release();

		// 测试 liveSession 在推理中途锁续租返回 0 -> 立刻 abort 并返回 409，不写助手消息
		redis.rejectNextRenewCount = 1;
		const slowPromise = rtA.opsServer!.handleRequest({
			method: "POST",
			url: `/api/v1/sessions/${liveSession.id}/messages`,
			headers: { authorization: "Bearer lc_alice_lost" },
			body: JSON.stringify({ content: "slow inference" }),
		});
		const slowRes = await slowPromise;
		expect(slowRes.status).toBe(409);
		expect(JSON.parse(slowRes.body)).toMatchObject({
			code: "CONFLICT",
			details: { reason: "stale_fencing_token" },
		});
		const afterAbortMsgs = await sharedRepo.listMessagesForUser(liveSession.id, "alice");
		expect(afterAbortMsgs?.items.map((m) => `${m.seq}:${m.role}`)).toEqual(["1:user"]);
	});
});
