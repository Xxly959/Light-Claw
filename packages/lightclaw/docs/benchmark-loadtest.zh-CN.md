# LightClaw 单实例与多实例 k6 压测与性能观测报告

本文档记录 LightClaw HTTP/SSE 服务在 **单实例 (`app` + `mysql:8.4`)** 与 **多实例 (`nginx:alpine` + `app-1`/`app-2` + `mysql:8.4` + `redis:7-alpine`)** + `@mariozechner/pi-ai` `mock/faux` 模式下的可控压测结果、原始 3 轮观测与中位数、Docker Desktop 资源配额、`grafana/k6` 复现命令，以及 `faux` 模式和单机共享卷边界。所有数值均来自同机 Compose 网络内实测输出，无估算或外推数据。

---

## 1. 测试环境与资源配额

| 项目 | 实测配置 |
| :--- | :--- |
| 运行载体 | Docker Desktop（`ServerVersion=29.7.2`, `Arch=aarch64`, macOS 宿主） |
| **Docker 配额** | **`CPUs=10`**, **`MemBytes=8,319,504,384`（约 7.75 GiB）** |
| 数据库 | `mysql:8.4`（实测 `VERSION() = 8.4.13`，专用低权限账号 `lightclaw_app`） |
| 压测工具 | `grafana/k6:latest`（`k6 v2.4.0 (commit/dd9395906d, go1.27.3, linux/arm64)`），挂载至 Compose 同一内网 |
| LLM 执行模式 | `LIGHTCLAW_LLM_MODE=mock`（`@mariozechner/pi-ai` faux provider） |
| 每组节奏 | 每组仅调整 **1 个自变量**；每配置清空 Docker 卷重启对齐基线，先执行 `5s` 预热，再连续运行 **3 轮 × `15s`** 取中位数 |

---

## 2. 复现命令

```bash
# 1. 启动被测实例（按实验组调整环境变量）
LIGHTCLAW_AUDIT_MAX_BYTES=536870912 \
LIGHTCLAW_MYSQL_POOL_SIZE=10 \
LIGHTCLAW_MAX_CONCURRENT_RUNS=64 \
LIGHTCLAW_PROVIDER_MAX_CONCURRENCY=64 \
LIGHTCLAW_CHANNEL_CACHE_MAX_ENTRIES=256 \
docker compose up -d --build

# 2. 在同一 Compose 网络中拉起 grafana/k6 容器压测（脚本位于 packages/lightclaw/scripts/loadtest-k6.js）
docker run --rm --network light-claw_default \
  -v "$(pwd)/packages/lightclaw/scripts/loadtest-k6.js:/scripts/loadtest-k6.js:ro" \
  -e BASE_URL=http://app:8080 \
  -e API_KEY=lc_demo_alice_key \
  -e K6_SCENARIO=messages \
  -e K6_VUS=40 \
  -e K6_SESSION_COUNT=60 \
  -e K6_DURATION=15s \
  grafana/k6:latest run /scripts/loadtest-k6.js
```

---

## 3. 实验 A：MySQL 连接池大小对比（`pool = 2` vs `10` vs `20`）

- **唯一自变量**：`LIGHTCLAW_MYSQL_POOL_SIZE`（`2` / `10` / `20`），其余参数固定：`40 VUs`、`60` 个独立会话（消除单会话串行锁偏差）、`15s`、`LIGHTCLAW_RATE_LIMIT_ENABLED=false`、`LIGHTCLAW_FAUX_TTFT_MS=0`、`LIGHTCLAW_AUDIT_MAX_BYTES=536870912`；每次请求交替执行 `POST /api/v1/sessions/:id/messages`（写双库 + 推理）与 `GET /api/v1/sessions/:id/messages?limit=20`。

### 中位数汇总（3 轮）

| `LIGHTCLAW_MYSQL_POOL_SIZE` | 中位 RPS | P50 (ms) | P95 (ms) | P99 (ms) | 5xx / 失败率 | 连接池排队增量中位数 (`lightclaw_db_pool_enqueued_total`) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `2` | **738.36** | 57.12 | 100.52 | 110.54 | 0 / 0.00% | 38,729 |
| `10` | **800.48** | 51.59 | 98.32 | 112.92 | 0 / 0.00% | 41,995 |
| `20` | **691.16** | 40.89 | 104.96 | 115.60 | 0 / 0.00% | 34,379 |

<details>
<summary>展开实验 A 全部 9 轮原始观测数据</summary>

| 配置 | 轮次 | 总请求 | RPS | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | 2xx / 5xx | 连接池排队增量 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `pool=2` | Run 1 | 11,126 | 738.36 | 57.12 | 100.52 | 110.54 | 184.69 | 11,066 / 0 | 38,729 |
| `pool=2` | Run 2 | 12,718 | 844.81 | 51.42 | 86.07 | 99.90 | 179.43 | 12,658 / 0 | 44,304 |
| `pool=2` | Run 3 | 10,596 | 703.84 | 58.29 | 131.98 | 191.25 | 238.95 | 10,536 / 0 | 36,872 |
| `pool=10` | Run 1 | 13,256 | 877.30 | 49.13 | 80.16 | 89.07 | 194.11 | 13,196 / 0 | 46,131 |
| `pool=10` | Run 2 | 12,076 | 800.48 | 51.65 | 98.32 | 112.92 | 193.41 | 12,016 / 0 | 41,995 |
| `pool=10` | Run 3 | 11,714 | 777.07 | 51.59 | 106.25 | 116.38 | 211.13 | 11,654 / 0 | 40,737 |
| `pool=20` | Run 1 | 10,664 | 705.84 | 39.97 | 104.96 | 115.60 | 227.99 | 10,604 / 0 | 35,043 |
| `pool=20` | Run 2 | 10,440 | 691.16 | 40.89 | 104.85 | 115.13 | 228.53 | 10,380 / 0 | 34,379 |
| `pool=20` | Run 3 | 9,920 | 656.01 | 50.22 | 117.24 | 137.53 | 219.81 | 9,860 / 0 | 32,652 |

</details>

**实测观察**：
1. 在 `pool=2 -> 10` 时，中位 RPS 从 `738.36` 升至 `800.48`（+8.4%），P50 从 `57.12 ms` 降至 `51.59 ms`；
2. 继续扩池至 `pool=20` 时，P50 降至 `40.89 ms`，但长尾（P95 `104.96 ms`、P99 `115.60 ms`）与总吞吐（`691.16 RPS`）反而略低于 `pool=10`，原因是单进程 Node.js 事件循环、本地审计文件每轮 `fsyncSync` 锁竞争与 InnoDB 行锁/上下文切换在 10 个连接时已接近单机饱和拐点；
3. **压测暴露出的默认配额行为**：首次压测未放宽 `LIGHTCLAW_AUDIT_MAX_BYTES`（默认 `16 MiB`）时，连续约 21,000 次 `POST /messages` 填满 `.audit` 目录配额后触发 Fail-Closed 的 `CriticalAuditError`（`503`）。已将 `LIGHTCLAW_AUDIT_MAX_BYTES` 暴露到 `docker-compose.yml`（默认仍为安全的 `16777216`，高并发压测按需上调）。

---

## 4. 实验 B：用户级令牌桶限流开关对比（`OFF` vs `ON`）

- **唯一自变量**：`LIGHTCLAW_RATE_LIMIT_ENABLED`（`false` vs `true`），开启时固定桶参数 `LIGHTCLAW_RATE_LIMIT_CAPACITY=30`、`LIGHTCLAW_RATE_LIMIT_REFILL_PER_SEC=20`；其余固定：`LIGHTCLAW_MYSQL_POOL_SIZE=10`、`20 VUs`、`20` 个独立会话、`15s` 高频 `GET /api/v1/sessions/:id/messages?limit=10`。开启限流时每轮重建干净状态并在 `setup()` 末尾等待 `2s` 使令牌桶回到满桶。

### 中位数汇总（3 轮）

| `LIGHTCLAW_RATE_LIMIT_ENABLED` | 中位总 RPS | P50 (ms) | P95 (ms) | P99 (ms) | 2xx 中位数 | 429 中位数 | 5xx | `poolEnqueuedDelta` 中位数 | `rate_limit_hits` (`allowed` / `rejected`) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `false`（关闭） | **8,008.79** | 2.16 | 3.01 | 3.71 | 136,373 | 0 | 0 | 407,604 | 0 / 0 |
| `true`（开启：`cap=30, refill=20/s`） | **31,671.96** | 0.44 | 0.98 | 1.43 | **329** | **538,888** | 0 | **43** | 349 / 538,888 |

<details>
<summary>展开实验 B 全部 6 轮原始观测数据</summary>

| 配置 | 轮次 | 总请求 | RPS | P50 (ms) | P95 (ms) | P99 (ms) | 2xx | 429 | 5xx | 连接池排队增量 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `rateLimit=false` | Run 1 | 136,393 | 8,008.79 | 2.16 | 3.01 | 3.71 | 136,373 | 0 | 0 | 407,665 |
| `rateLimit=false` | Run 2 | 132,638 | 7,791.85 | 2.19 | 3.16 | 4.26 | 132,618 | 0 | 0 | 395,921 |
| `rateLimit=false` | Run 3 | 136,461 | 8,015.59 | 2.16 | 2.99 | 3.61 | 136,441 | 0 | 0 | 407,604 |
| `rateLimit=true` | Run 1 | 509,004 | 29,868.98 | 0.48 | 1.08 | 1.54 | 329 | 508,655 | 0 | 1 |
| `rateLimit=true` | Run 2 | 539,237 | 31,671.96 | 0.44 | 0.98 | 1.43 | 329 | 538,888 | 0 | 43 |
| `rateLimit=true` | Run 3 | 587,614 | 34,506.75 | 0.40 | 0.90 | 1.30 | 329 | 587,265 | 0 | 43 |

</details>

**实测观察**：
1. 令牌桶按 `CAPACITY=30 + 20 req/s × 15s` 将 `alice` 的 `2xx` 放行总量精准收敛在 **`329` 次/15s**；
2. 超额突发请求在认证后、`getSession`/`MySQL` 查询**之前**于内存拦截返回 `429 RATE_LIMITED + Retry-After`（P99 `1.43 ms`），使 `15s` 内的 MySQL 连接池排队增量从 **`407,604` 降至 `43`**，服务端全程 `0` 次 `5xx`。

---

## 5. 实验 C：真实感长连接 SSE 并发压测

- **固定配置**：`LIGHTCLAW_MYSQL_POOL_SIZE=20`、`LIGHTCLAW_FAUX_TTFT_MS=200`（首字延迟 `200 ms`）、`LIGHTCLAW_FAUX_TOKENS_PER_SEC=40`（约 `200` 字符回复对应约 `1.8s–2.0s` 单路 SSE 流持连时长）、`LIGHTCLAW_MAX_CONCURRENT_RUNS=256`、`LIGHTCLAW_PROVIDER_MAX_CONCURRENCY=256`、`LIGHTCLAW_CHANNEL_CACHE_MAX_ENTRIES=512`、`15s`，每 `200 ms` 采样一次 `/metrics` 读取真实 `lightclaw_sse_active_connections`。

### 中位数汇总（3 轮）

| 并发 VU / 会话数 | 中位 RPS | P50 (ms) | P95 (ms) | P99 (ms) | 采样峰值 `lightclaw_sse_active_connections` 中位数 | 2xx 中位数 | 5xx / 非预期失败率 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `50 VUs` | **27.73** | 2,014.61 | 2,057.81 | 2,061.27 | **50** | 400 | 0 / 0.00% |
| `100 VUs` | **54.83** | 2,027.97 | 2,126.56 | 2,153.43 | **100** | 800 | 0 / 0.00% |
| `150 VUs`（独立干净基线） | **80.33** | 2,062.34 | 2,159.08 | 2,293.04 | **150** | 1,200 | 0 / 0.00% |

> **边界实录**：在未清空卷、同一实例连续累加执行 9 轮 SSE（`warmup 30 + 50×3 + 100×3 + 150×2` 共 930 个累计会话目录后第 3 轮 `150 VUs`）时曾出现 `status5xx=978`；在独立干净基线下，**150 路并发约 2 秒级长连接 SSE 连续 3 轮全部 `0.00%` 失败**，`/metrics` 真实观测到并发 SSE 活跃数达到 `150` 且每条响应均完整包含 `event: start / delta / done`。

<details>
<summary>展开实验 C 全部 9 轮原始观测数据</summary>

| 并发 | 轮次 | 总请求 | RPS | P50 (ms) | P95 (ms) | P99 (ms) | 2xx | 5xx | 采样峰值 `lightclaw_sse_active_connections` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `50 VUs` | Run 1 | 450 | 27.82 | 2,014.61 | 2,047.21 | 2,058.88 | 400 | 0 | 50 |
| `50 VUs` | Run 2 | 450 | 27.73 | 2,011.25 | 2,058.32 | 2,061.27 | 400 | 0 | 50 |
| `50 VUs` | Run 3 | 450 | 27.69 | 2,028.45 | 2,057.81 | 2,066.48 | 400 | 0 | 50 |
| `100 VUs` | Run 1 | 900 | 54.83 | 2,039.51 | 2,133.06 | 2,153.06 | 800 | 0 | 100 |
| `100 VUs` | Run 2 | 900 | 54.98 | 2,015.02 | 2,091.41 | 2,153.43 | 800 | 0 | 100 |
| `100 VUs` | Run 3 | 900 | 54.80 | 2,027.97 | 2,126.56 | 2,157.34 | 800 | 0 | 100 |
| `150 VUs` | Run 1 | 1,350 | 80.11 | 2,062.34 | 2,223.54 | 2,294.78 | 1,200 | 0 | 150 |
| `150 VUs` | Run 2 | 1,350 | 82.07 | 2,002.75 | 2,137.81 | 2,285.09 | 1,200 | 0 | 150 |
| `150 VUs` | Run 3 | 1,350 | 80.33 | 2,072.26 | 2,159.08 | 2,293.04 | 1,200 | 0 | 150 |

</details>

---

## 6. 实测阶段补充的 MySQL 8.4 `idempotency_keys` 索引计划

在真实 `mysql:8.4.13` 容器上对 [002_idempotency_keys.sql](../migrations/mysql/002_idempotency_keys.sql) 执行 `EXPLAIN`：

- 按 `(user_id, idempotency_key)` 幂等查重：`type=const`、`key=uk_idempotency_user_key`、`key_len=1028`、`rows=1`、`filtered=100.00`；
- 按 `expires_at <= ?` 过期清理：`type=range`、`key=idx_idempotency_expires`、`key_len=7`、`Extra=Using where`。

---

## 7. 多实例复现命令与实验 D–F（Nginx + 2×App + MySQL + Redis）

```bash
# 1. 拉起 5 服务多实例栈（app-1/app-2 独立 control 卷 + 共享 workspace 卷 + Nginx 反代 + Redis + MySQL）
LIGHTCLAW_AUDIT_MAX_BYTES=536870912 \
LIGHTCLAW_MYSQL_POOL_SIZE=10 \
docker compose -f docker-compose.multi.yml up -d --build

# 2. 通过 Compose 内网的 nginx:8080 执行压测
docker run --rm --network light-claw_default \
  -v "$(pwd)/packages/lightclaw/scripts/loadtest-k6.js:/scripts/loadtest-k6.js:ro" \
  -e BASE_URL=http://nginx:8080 \
  -e API_KEY=lc_demo_alice_key \
  -e K6_SCENARIO=messages \
  -e K6_VUS=40 \
  -e K6_SESSION_COUNT=60 \
  -e K6_DURATION=15s \
  grafana/k6:latest run /scripts/loadtest-k6.js
```

---

## 8. 实验 D：Nginx 后单实例 vs 双实例水平扩展对照（`40 VUs` 读写）

- **唯一自变量**：Nginx upstream 后端实例数量（`1× app-1` vs `2× app-1 + app-2`）；其余全部一致：经过同一 `nginx:alpine`、共享 `mysql:8.4` 与 `redis:7-alpine`（`LIGHTCLAW_SESSION_LOCK_MODE=redis`）、`LIGHTCLAW_MYSQL_POOL_SIZE=10`、`LIGHTCLAW_MAX_CONCURRENT_RUNS=4`、`LIGHTCLAW_PROVIDER_MAX_CONCURRENCY=8`、`LIGHTCLAW_AUDIT_MAX_BYTES=536870912`、`40 VUs`、`60` 会话、`15s` 混合 `POST + GET /messages`。

### 中位数汇总（3 轮）

| 拓扑规模 | 中位 RPS | P50 (ms) | P95 (ms) | P99 (ms) | 5xx / 失败率 | 连接池排队增量中位数（合计） | 流量分布典型值 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `1× app-1` | **721.79** | 18.84 | 113.76 | 143.74 | 0 / 0.00% | 14,558 | `app-1`: 10,945 |
| `2× app-1 + app-2` | **834.42** | 11.26 | 150.40 | 179.34 | 0 / 0.00% | 5,483 | `app-1`: 6,323 / `app-2`: 6,322 |

<details>
<summary>展开实验 D 全部 6 轮原始观测数据</summary>

| 拓扑 | 轮次 | 总请求 | RPS | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | 2xx / 5xx | 各实例 HTTP 增量 | 连接池排队增量 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | ---: |
| `1× app` | Run 1 | 10,938 | 721.79 | 15.39 | 113.76 | 127.84 | 208.20 | 10,878 / 0 | `app-1`: 10,945 | 14,558 |
| `1× app` | Run 2 | 11,698 | 770.47 | 18.84 | 110.11 | 143.74 | 217.00 | 11,638 / 0 | `app-1`: 11,707 | 17,606 |
| `1× app` | Run 3 | 7,212 | 473.68 | 25.11 | 211.73 | 273.36 | 337.10 | 7,152 / 0 | `app-1`: 7,219 | 7,389 |
| `2× app` | Run 1 | 12,934 | 852.93 | 9.66 | 138.60 | 151.62 | 212.89 | 12,874 / 0 | `app-1`: 6,472 / `app-2`: 6,473 | 5,436 |
| `2× app` | Run 2 | 12,568 | 830.24 | 11.26 | 157.30 | 179.41 | 235.58 | 12,508 / 0 | `app-1`: 6,292 / `app-2`: 6,290 | 5,483 |
| `2× app` | Run 3 | 12,634 | 834.42 | 13.88 | 150.40 | 179.34 | 227.56 | 12,574 / 0 | `app-1`: 6,323 / `app-2`: 6,322 | 6,469 |

</details>

**实测观察**：
1. Nginx upstream 均匀将请求拆分为 `app-1:app-2 ≈ 50%:50%`；连接池总排队增量从单实例中位数 `14,558` 降至双实例合计 `5,483`，中位延时 P50 从 `18.84 ms` 降至 `11.26 ms`，中位吞吐从 `721.79 RPS` 升至 `834.42 RPS`（+15.6%），波动明显更小（Run 1–3 在 `830–853 RPS` 之间）；
2. 在同宿主机（10 CPU）且未做会话粘性（Sticky Session）下未达到 2 倍线性翻倍的客观原因：一是从 Nginx 到两个后端按请求轮询，导致每次切换实例触发 `fencingToken` 缓存失效并从共享卷重新加载 `context.jsonl`；二是两实例仍竞争同一宿主机的单个 `mysql:8.4`、单个 `redis:7-alpine` 与同一宿主机磁盘 I/O。

---

## 9. 实验 E：双实例全局共享 Redis Lua 限流开关对照（`OFF` vs `ON`）

- **唯一自变量**：`LIGHTCLAW_RATE_LIMIT_ENABLED`（`false` vs `true`），开启时固定 `LIGHTCLAW_RATE_LIMIT_BACKEND=redis`、`CAPACITY=30`、`REFILL_PER_SEC=20`；其余固定：`2× app-1 + app-2`、`nginx`、`20 VUs`、`20` 会话、`15s`。

### 中位数汇总（3 轮）

| 共享 Redis 限流 | 中位总 RPS | P50 (ms) | P95 (ms) | P99 (ms) | 2xx 中位数 | 429 中位数 | 5xx | `poolEnqueuedDelta` 中位数 | `rate_limit_hits` (`allowed` / `rejected`) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `false`（关闭） | **12,992.10** | 1.17 | 2.41 | 3.17 | 221,153 | 0 | 0 | 35,163 | 0 / 0 |
| `true`（开启：Redis Lua `cap=30, 20/s`） | **25,095.51** | 0.59 | 1.19 | 1.70 | **329** | **427,375** | 0 | **0** | 349 / 427,375 |

<details>
<summary>展开实验 E 全部 6 轮原始观测数据</summary>

| 配置 | 轮次 | 总请求 | RPS | P50 (ms) | P95 (ms) | P99 (ms) | 2xx | 429 | 5xx | 各实例 HTTP 增量 (`app-1` / `app-2`) | 连接池排队增量 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | ---: |
| `rateLimit=false` | Run 1 | 250,635 | 14,721.23 | 1.04 | 2.08 | 2.72 | 250,615 | 0 | 0 | 125,324 / 125,324 | 34,048 |
| `rateLimit=false` | Run 2 | 221,173 | 12,992.10 | 1.17 | 2.41 | 3.17 | 221,153 | 0 | 0 | 110,593 / 110,591 | 35,163 |
| `rateLimit=false` | Run 3 | 203,121 | 11,931.85 | 1.26 | 2.71 | 3.60 | 203,101 | 0 | 0 | 101,568 / 101,567 | 36,362 |
| `rateLimit=true` | Run 1 | 431,306 | 25,312.62 | 0.59 | 1.16 | 1.61 | 329 | 430,957 | 0 | 215,661 / 215,656 | 0 |
| `rateLimit=true` | Run 2 | 423,067 | 24,834.05 | 0.60 | 1.19 | 1.70 | 329 | 422,718 | 0 | 211,541 / 211,540 | 0 |
| `rateLimit=true` | Run 3 | 427,724 | 25,095.51 | 0.59 | 1.19 | 1.70 | 329 | 427,375 | 0 | 213,868 / 213,867 | 0 |

</details>

**实测观察**：
1. 尽管请求以约 `50% / 50%` 均分打入两个独立 Node.js 容器（每轮每实例超 21 万次），Redis Lua 全局令牌桶仍将 `alice` 在 15 秒内的 `2xx` 放行总数**连续 3 轮精确收敛在 `329` 次**（与单实例实验 B 完全相同，而非随实例数翻倍为 ~658）；
2. 全集群 MySQL 连接池排队增量为 **`0`**，P99 响应延时 `1.70 ms`，`5xx = 0`。

---

## 10. 实验 F：双实例 Nginx 代理下长连接 SSE 并发压测（`150 / 200 VUs`）

- **固定配置**：`2× app-1 + app-2` + `nginx:alpine`（`proxy_buffering off`）、`LIGHTCLAW_MYSQL_POOL_SIZE=10`、`LIGHTCLAW_FAUX_TTFT_MS=200`、`LIGHTCLAW_FAUX_TOKENS_PER_SEC=40`、`LIGHTCLAW_MAX_CONCURRENT_RUNS=200`、`LIGHTCLAW_PROVIDER_MAX_CONCURRENCY=200`、`LIGHTCLAW_CHANNEL_CACHE_MAX_ENTRIES=512`，每个 VU 规模前重建干净容器卷，并以独立侧车容器每 `200 ms` 同时采集 `app-1` 与 `app-2` `/metrics` 汇总活跃 SSE 数。

### 中位数汇总（3 轮）

| 并发 VU / 会话数 | 中位 RPS | P50 (ms) | P95 (ms) | P99 (ms) | 汇总峰值 `sse_active_connections`（`app-1` / `app-2`） | 2xx 中位数 | 5xx / 失败率 |
| :--- | ---: | ---: | ---: | ---: | :--- | ---: | ---: |
| `150 VUs`（双实例干净基线） | **82.93** | 1,940.49 | 2,144.55 | 2,189.79 | **150**（`86` / `79`） | 1,200 | 0 / 0.00% |
| `200 VUs`（双实例干净基线） | **109.68** | 1,934.58 | 2,176.86 | 2,275.00 | **200**（`113` / `103`） | 1,600 | 0 / 0.00% |

<details>
<summary>展开实验 F 全部 6 轮原始观测数据</summary>

| 并发 | 轮次 | 总请求 | RPS | P50 (ms) | P95 (ms) | P99 (ms) | 2xx | 5xx | 汇总峰值 SSE（`app-1` + `app-2`） |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `150 VUs` | Run 1 | 1,350 | 82.93 | 1,955.78 | 2,144.55 | 2,251.67 | 1,200 | 0 | **150**（`88` / `79`） |
| `150 VUs` | Run 2 | 1,350 | 82.89 | 1,940.49 | 2,176.10 | 2,189.79 | 1,200 | 0 | **150**（`86` / `77`） |
| `150 VUs` | Run 3 | 1,350 | 83.06 | 1,938.17 | 2,124.41 | 2,167.93 | 1,200 | 0 | **150**（`82` / `81`） |
| `200 VUs` | Run 1 | 1,800 | 109.69 | 1,943.56 | 2,168.63 | 2,290.30 | 1,600 | 0 | **200**（`111` / `103`） |
| `200 VUs` | Run 2 | 1,800 | 109.49 | 1,934.58 | 2,176.86 | 2,275.00 | 1,600 | 0 | **200**（`113` / `106`） |
| `200 VUs` | Run 3 | 1,800 | 109.68 | 1,924.15 | 2,238.42 | 2,267.32 | 1,600 | 0 | **200**（`113` / `103`） |

</details>

**实测观察**：双实例在每个连接池仅配置 `10` 连接下稳态承载 **200 路同步 ~1.9s SSE 长连接**（`1,600` 次 `/messages` 流式请求/15s），全部经 `nginx` 透传完整 `event: start / delta / done` 帧，`0` 错误且分摊均衡（200 VU 下两实例 HTTP 请求增量均为 `993–1001`）。

---

## 11. `faux` 压测模式与多实例局限说明

1. **无真实上游网络与推理抖动**：`LIGHTCLAW_LLM_MODE=mock` 通过进程内定时/速率生成器模拟 TTFT 与流式速率，不包含公网 TLS 握手、云端大模型 API 队列波动、TCP 重传或真 GPU Prefill/Decode 显存抖动；
2. **同宿主机回环容器网络**：`k6`、`nginx`、`app-1`/`app-2`、`mysql:8.4`、`redis:7-alpine` 均运行于同一台 macOS Docker Desktop（`10 CPUs, 7.75 GiB RAM`）的虚拟网卡桥接上，未经过跨机房/跨可用区网络 RTT；
3. **共享工作区与进程级上限**：`<workDir>`（`context.jsonl`）仍为单宿主机共享 Docker 卷（跨物理机需改为对象存储或消息存储方案），且 `GlobalRunScheduler` / `ProviderGovernor` 并发上限仍按单实例生效（全集群 `N × limit`）；
4. **结论边界**：上述数据验证的是 **LightClaw 后端 HTTP/SSE 协议栈、MySQL 8 连接池队列背压、`Idempotency-Key` 写入路径、Nginx 反向代理、Redis 分布式锁与共享 Lua 令牌桶开销**，不能直接等同于接入真实云端大模型 API 时的端到端生产 QPS。

---

## 12. 真实模型（`live`）档位 A 低并发端到端实测（DeepSeek API）

在完成上述 `mock/faux` 200 路压测后，补充了一组 **真实云端大模型 API（`LIGHTCLAW_LLM_MODE=live`）** 的低并发端到端验证，用于确认真实流式解析、异步断线续传与主备自动降级链路可工作，并直接暴露不曾被 `faux` 覆盖的异常分类缺陷。

### 测试配置与拓扑边界

- **运行形态**：单实例 Node.js (`tsx packages/lightclaw/src/main.ts --sandbox=host`) + SQLite WAL (`LIGHTCLAW_DB_DRIVER=sqlite`) + 内存会话锁 (`LIGHTCLAW_SESSION_LOCK_MODE=memory`)，直接经公网 HTTPS 请求 `https://api.deepseek.com`（因当前执行沙箱禁止访问 `/var/run/docker.sock`，本组未叠加 Nginx/MySQL/Redis 容器层，与第 3–10 节多实例 `mock` 压测互补）。
- **模型与并发参数**：`deepseek/deepseek-flash`（`deepseek-flash.models.json`，`api="openai-completions"`，`thinkingLevel="off"`），`LIGHTCLAW_MAX_CONCURRENT_RUNS=16`、`LIGHTCLAW_PROVIDER_MAX_CONCURRENCY=16`、`LIGHTCLAW_RATE_LIMIT_ENABLED=false`、`LIGHTCLAW_AUDIT_MAX_BYTES=67108864`。
- **请求约束**：全部为无工具调用的短提示词、每会话最多 4 轮连续对话，单轮不累积长上下文。

### 同步 SSE 实测结果（Check 1 / 2a / 2b）

| 阶段 | 并发 × 轮次 | 总请求 | 成功 / 429 / 5xx / SSE异常 | 墙钟时长 (s) | 实测 RPS | TTFT P50 / P95 / Max (ms) | 总耗时 P50 / P95 / Max (ms) | 峰值 `sse_active_connections` | 总 `input` / `output` tokens |
| :--- | :--- | ---: | :--- | ---: | ---: | :--- | :--- | ---: | :--- |
| Check 1（冒烟） | `1 × 1` | 1 | `1 / 0 / 0 / 0`（100%） | — | — | `833.42`（单次） | `833.59`（单次） | — | `3,861 / 2` |
| Check 2a | `5 × 4` | 20 | `20 / 0 / 0 / 0`（100%） | 2.87 | **6.97** | `619.28 / 825.59 / 827.05` | `638.11 / 825.69 / 854.45` | **5** | `79,074 / 232` |
| Check 2b | `10 × 4` | 40 | `40 / 0 / 0 / 0`（100%） | 2.83 | **14.14** | `617.06 / 830.80 / 942.18` | `657.83 / 914.17 / 944.06` | **10** | `158,258 / 502` |

> 说明：自定义 `deepseek-flash.models.json` 未填写 `cost` 单价字段，因此响应内 `cost_usd` 记为 `0`；Prometheus `lightclaw_model_attempts_total` 增量与总成功请求数严格一致（Check 2a = `20`、Check 2b = `40`）。

### 异步断线续传与主备降级实测（Check 3 / Check 4）

1. **Check 3（`live` 模式异步 `POST /runs` + 中途断连 + `Last-Event-ID` 续传）**：
   - 首段连接以 `Last-Event-ID: 0` 订阅，收到 `2` 个 `delta` 帧（事件 ID `[1, 2, 3]`，累计 `34` 字符）后主动 `abort` 断连；
   - 以 `Last-Event-ID: 3` 重连后收到事件 ID `[4, 5, 6]`（累计 `58` 字符）直至 `event: done`，ID 严格单调无重叠；
   - 最终 `GET /api/v1/runs/:id` 状态为 `completed`，拼接文本 `34 + 58 = 92` 字符与落库持久化 `assistant_message.content` 及 `done` 帧完全一致（`input_tokens=3,865`、`output_tokens=55`）。
2. **Check 4（主模型不可达自动降级 `broken-primary/broken-flash` -> `deepseek/deepseek-flash`）**：
   - **修复前实测暴露的真实问题**：将主模型指向不可达本地端口 `http://127.0.0.1:1/v1` 后，OpenAI SDK 抛出 `APIConnectionError`（消息仅为 `"Connection error."`，不含 `ECONNREFUSED`），而 `src/model-router.ts` 中 `isRetryableModelError` 原 `RETRYABLE_HINTS` 未匹配 `connection error`，导致未切备且耗尽重试（Prometheus `broken-primary/broken-flash` `status="error"` 计 `4` 次，总耗时 `19,336.58 ms`，SSE 返回 `UPSTREAM_UNAVAILABLE`）。
   - **修复后复测结果**：在 `RETRYABLE_HINTS` 补充 `connection error|socket hang up` 后复测 1 次请求，SSE 在 `2,149.04 ms`（TTFT `2,148.92 ms`）内完整返回 `FALLBACK_OK`（`input_tokens=3,846`、`output_tokens=4`、`0` 错误）；Prometheus `lightclaw_model_attempts_total` 精确记录 `broken-primary/broken-flash` `status="error"` = `1`、`deepseek/deepseek-flash` `status="success"` = `1`（注：`session-service.ts` 落库的 `assistant_message.model_id` 仍记录会话配置主模型名 `broken-flash`，实际命中模型以 `lightclaw_model_attempts_total` 为准）。

### 实测边界

- 本组验证仅覆盖 `1–10` 路短对话低并发与无工具单轮问答，**不可线性外推至 200 路真实模型并发**；真实高并发下仍受限于厂商账号 RPM/TPM 配额、工具执行沙箱耗时、长上下文与长流空闲保活超时。
