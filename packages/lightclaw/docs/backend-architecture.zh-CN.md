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
- `LIGHTCLAW_MAX_CONCURRENT_RUNS`（默认 `4`，范围 `1..64`）
- `LIGHTCLAW_MAX_WAITING_RUNS`（默认 `64`，范围 `1..512`）
- `LIGHTCLAW_SCHEDULER_WAIT_MS`（默认 `60000`，范围 `1000..600000`）
- `LIGHTCLAW_PROVIDER_MAX_CONCURRENCY`（默认 `8`，范围 `1..64`）
- `LIGHTCLAW_PROVIDER_RPM`（可选，单供应商每分钟请求上限 `1..10000`）
- `LIGHTCLAW_OPS_HOST`（默认 `127.0.0.1`）
- `LIGHTCLAW_OPS_PORT`（可选，`0..65535`，设置后开启 Ops HTTP）
- `LIGHTCLAW_OPS_AUTH_TOKEN`（监听非回环地址时必填）

---

## 5. 离线基准复现与多实例演进路径

- 运行本地基准（零网络/零付费凭证）：
  ```bash
  TMPDIR=/private/tmp npx tsx packages/lightclaw/scripts/bench-backend.mjs
  ```
- **向多实例集群演进**：当前运行态仍为单机单实例模式；如需多机水平扩展，只需保持 Gateway（飞书/Slack 长连接）与 Worker Pool 分离，并将控制层仓储接口从 SQLite WAL 替换为 PostgreSQL（任务领取采用 `SELECT ... FOR UPDATE SKIP LOCKED`、并发排他复用 `channel_leases` + `fencing_token`、审计与状态同库事务提交）。
