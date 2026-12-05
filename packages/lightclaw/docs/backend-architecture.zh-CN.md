# LightClaw 后端工程基建说明

为了在不引入重型外部中间件的前提下解决单机文件存储、跨频道并发与线上可观测性的工程短板，LightClaw 内建了三层零额外第三方依赖的后端基建（全部基于 Node.js `>=22.19.0` 原生 `node:sqlite`、`node:http`、`node:perf_hooks`）。

---

## 1. SQLite WAL 统一控制面与 FTS5 增量索引（`src/storage/sqlite-store.ts`）

- **单库 ACID 事务与 WAL**：默认在 `<controlDir>/lightclaw-state.sqlite`（权限 `0o600`，`lstatSync` 校验拒绝符号链接）开启 `PRAGMA journal_mode = WAL`、`synchronous = NORMAL`、`busy_timeout = 5000`，由 `schema_migrations` 管理版本化表结构。
- **审计双写与索引查询**：[audit/tool-audit.ts](file:///Users/x/Light-Claw/packages/lightclaw/src/audit/tool-audit.ts) 与 [observability.ts](file:///Users/x/Light-Claw/packages/lightclaw/src/observability.ts) 在写入原有 JSONL 权威日志的同时，自动镜像至 `tool_audit_events`（建有 `(channel_id, ts)`、`(tool_name, outcome)`、`(decision, ts)`、`(run_id)` 复合索引）与 `run_events`。`lightclaw-audit` CLI 新增 `--since=<ISO>`、`--until=<ISO>`、`--stats` 并优先走 SQLite 只读索引查询。
- **乐观锁与租约原语**：提供 `inbox_ledger` 的 `compareAndSwapInboxStatus`（基于 `revision` 原子 CAS）以及 `channel_leases`（带单调递增 `fencing_token` 与过期接管的频道排他租约）。
- **冷归档 FTS5 增量索引**：[archive-search.ts](file:///Users/x/Light-Claw/packages/lightclaw/src/memory/archive-search.ts) 将 LightClaw 的中英双语分词结果写入 `archive_chunks` + `archive_chunks_fts`（`unicode61`），通过 `(dev, ino, byte_offset)` 追踪文件增量追加或轮转截断，避免每次检索 `log.jsonl` 都全量读入 `16 MiB` 重算 BM25。

---

## 2. 跨频道全局并发调度与共享熔断限流（`src/concurrency/`）

- **全局公平调度器（`GlobalRunScheduler`）**：限制跨频道最大并发执行数（`LIGHTCLAW_MAX_CONCURRENT_RUNS`，默认 `4`）与等待队列容量（`LIGHTCLAW_MAX_WAITING_RUNS`，默认 `64`），普通消息按频道轮转公平出队避免长任务饥饿，`/approve` 审批续跑进入 `"high"` 优先通道，支持 `AbortSignal` 取消与排队超时（`LIGHTCLAW_SCHEDULER_WAIT_MS`）。
- **共享熔断器与令牌桶限流（`ProviderGovernor` + `TokenBucketLimiter`）**：
  - 按 `provider/model` 维护跨频道共享的 3 态熔断器（`closed` → `open` → `half-open`），冷却期后只放行**单个并发探针**，探针失败指数退避，消除多频道并发重试引起的惊群效应。
  - 支持单供应商并发舱壁（`LIGHTCLAW_PROVIDER_MAX_CONCURRENCY`，默认 `8`）及可选 RPM 令牌桶限流（`LIGHTCLAW_PROVIDER_RPM`）。
- **MCP 并发舱壁**：[mcp/manager.ts](file:///Users/x/Light-Claw/packages/lightclaw/src/mcp/manager.ts) 按 server 限制在途工具调用并发（`maxConcurrentCalls`，默认 `4`，范围 `1..32`）。

---

## 3. Ops HTTP 控制面与 Prometheus 指标（`src/ops/`）

设置 `LIGHTCLAW_OPS_PORT` 后启用原生 `node:http` 控制面（默认绑定 `127.0.0.1`；绑定非回环地址时强制要求 `LIGHTCLAW_OPS_AUTH_TOKEN`，启动 Fail-Closed）：

| 端点 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /healthz` | 无 | 进程存活与停机态探针（`200` / `503`） |
| `GET /readyz` | 无 | 运行时就绪、平台连接与 MCP 状态探针（`200` / `503`） |
| `GET /metrics` | Bearer Token（配置时） | Prometheus 0.0.4 文本指标（运行数、调度等待直方图、工具耗时、模型尝试/成本、MCP 状态、Event Loop p99 延迟、RSS 内存） |
| `GET /api/v1/status` | Bearer Token（配置时） | 调度器、供应商熔断器、SQLite 行数统计与路由快照 |
| `GET /api/v1/audit` | Bearer Token（配置时） | SQLite 索引审计分页检索与汇总（支持 `tool` / `channel` / `outcome` / `decision` / `since` / `until` / `limit` / `offset`） |
| `GET /api/v1/mcp` | Bearer Token（配置时） | 已配置 MCP Server 连接快照 |

---

## 4. 环境变量一览

- `LIGHTCLAW_SQLITE_ENABLED`（默认 `true`）
- `LIGHTCLAW_MAX_CONCURRENT_RUNS`（默认 `4`，范围 `1..512`）
- `LIGHTCLAW_MAX_WAITING_RUNS`（默认 `64`，范围 `1..2048`）
- `LIGHTCLAW_SCHEDULER_WAIT_MS`（默认 `60000`，范围 `1000..600000`）
- `LIGHTCLAW_PROVIDER_MAX_CONCURRENCY`（默认 `8`，范围 `1..512`）
- `LIGHTCLAW_PROVIDER_RPM`（可选，单供应商每分钟请求上限 `1..10000`）
- `LIGHTCLAW_OPS_HOST`（默认 `127.0.0.1`）
- `LIGHTCLAW_OPS_PORT`（可选，`0..65535`，设置后开启 Ops HTTP）
- `LIGHTCLAW_OPS_AUTH_TOKEN`（监听非回环地址时必填）
- `LIGHTCLAW_INSTANCE_ID`（实例标识，透出 `X-LightClaw-Instance` 与锁持有者前缀）
- `LIGHTCLAW_REDIS_URL`（多实例 Redis 连接串，例如 `redis://redis:6379/0`）
- `LIGHTCLAW_SESSION_LOCK_MODE`（`memory | redis`；配置 `LIGHTCLAW_REDIS_URL` 时默认 `redis`）
- `LIGHTCLAW_SESSION_LOCK_TTL_MS`（分布式锁 TTL，默认 `30000`，范围 `1000..600000`）
- `LIGHTCLAW_SESSION_LOCK_WAIT_MS`（等锁有界超时，默认 `10000`，超时返回 `409`）
- `LIGHTCLAW_RATE_LIMIT_BACKEND`（`memory | redis`；配置 `LIGHTCLAW_REDIS_URL` 时默认 `redis`）
- `LIGHTCLAW_DISABLE_RUNNER_CACHE`（默认 `false`；设为 `true` 时每次请求后强制释放 `AgentRunner`）

---

## 5. 多实例水平扩展架构、一致性保障与实测边界

通过 [docker-compose.multi.yml](../../../docker-compose.multi.yml) 与 [deploy/nginx.conf](../../../deploy/nginx.conf) 部署 `nginx + 2x app + mysql:8.4 + redis:7-alpine` 时，多实例协同设计及工程边界如下：

1. **分布式会话锁与 Fencing Token（[src/redis/session-lock.ts](../src/redis/session-lock.ts)）**：
   - 三个原子 Lua 脚本：`SET lockKey owner PX ttlMs NX` + 单调递增 `fenceKey`（接受数据库 `sessions.last_fencing_token` 作为 `minFence` 下界，即使 Redis 丢失键也不回退）；心跳续租（`ttlMs / 3`）校验 `GET == owner` 后 `PEXPIRE`；释放锁校验 `GET == owner` 后 `DEL`。
   - **有界等锁与故障策略**：等待超过 `LIGHTCLAW_SESSION_LOCK_WAIT_MS` 返回 `409 CONFLICT`；Redis 不可用或命令异常按 **Fail-Closed** 返回 `503 UPSTREAM_UNAVAILABLE`，并在 `/readyz` 汇报 `redis.ok = false`。
2. **跨实例 Runner 缓存失效与 `context.jsonl` 一致性边界**：
   - 每个实例在持锁后对比本地 `lastSessionFencingTokens` 与 `sessions.last_fencing_token` / 新租约 token；若已被其他实例推进，立即驱逐本地 `ChannelState` 与 `AgentRunner` 并从共享目录重新加载 `context.jsonl`；同时提供 `LIGHTCLAW_DISABLE_RUNNER_CACHE=true` 供无状态调试。
   - **`context.jsonl` 与数据库隔离差距**：关系型库写入受 `sessions.last_fencing_token` 事务强校验保护（过期 token 直接回滚并抛 `StaleFencingTokenError`）；但 `<workDir>/http-<session_id>/context.jsonl` 属于普通追加写文件，不受 MySQL 事务回滚保护。为此系统在 `runner.run()` 前及落库前再次调用 `lease.assertValid()`，且一旦心跳续租返回 `0` 或失败立即触发 `abortController.abort()` 中止推理；尽管如此，在网络抖动或进程被操作系统长期挂起（STW > `ttlMs`）的极端窗口下，`context.jsonl` 仍存在极短的毫秒级并发追加残留窗口，不可声称文件系统写操作已达到数据库级强原子一致性。
3. **实例独立控制目录（`controlDir`）**：
   - `app-1` 与 `app-2` 各自挂载独立的 Docker 卷（`lightclaw_control_1` 与 `lightclaw_control_2`），因此 `instance.lock`、控制面 `lightclaw-state.sqlite`、`.audit/` 与 `health.json` 完全隔离、互不抢锁。
4. **全局共享令牌桶限流（[src/redis/rate-limiter.ts](../src/redis/rate-limiter.ts)）**：
   - 使用 Redis 服务端 `TIME` 的 Lua 令牌桶脚本实现用户级跨实例统一配额，避免 `N` 个实例导致实际限流阈值放大为 `N × capacity`；Redis 故障时同样 Fail-Closed 返回 `503`。
5. **当前单机卷与每实例限额边界**：
   - 共享工作区 `<workDir>`（保存各会话 `context.jsonl`）依赖单宿主机 Docker Named Volume，**不支持跨物理机/跨可用区无共享存储部署**（若后续要多机无共享部署，需将 `context.jsonl` 上收至对象存储/MySQL blob 或切换异步 Run Worker 模型）。
   - `GlobalRunScheduler`（`LIGHTCLAW_MAX_CONCURRENT_RUNS`）与 `ProviderGovernor` 熔断限流器仍按进程内生效，因此集群总模型并发上限为 `N × limit`。

---

## 6. 离线基准复现

- 运行本地基准（零网络/零付费凭证）：
  ```bash
  TMPDIR=/private/tmp npx tsx packages/lightclaw/scripts/bench-backend.mjs
  ```
