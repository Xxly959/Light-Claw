# LightClaw 单实例 k6 压测与性能观测报告

本文档记录 LightClaw HTTP/SSE 服务在 **单实例 (`app` + `mysql:8.4`) + `@mariozechner/pi-ai` `mock/faux` 模式** 下的可控压测结果、原始 3 轮观测与中位数、Docker Desktop 资源配额、`grafana/k6` 复现命令，以及 `faux` 模式明确局限。所有数值均来自同机 Compose 网络内实测输出，无估算或外推数据。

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

## 7. `faux` 压测模式的局限说明

1. **无真实上游网络与推理抖动**：`LIGHTCLAW_LLM_MODE=mock` 通过进程内定时/速率生成器模拟 TTFT 与流式速率，不包含公网 TLS 握手、云端大模型 API 队列波动、TCP 重传或真 GPU Prefill/Decode 显存抖动；
2. **同宿主机回环容器网络**：`k6`、`app`、`mysql:8.4` 均运行于同一台 macOS Docker Desktop（`10 CPUs, 7.75 GiB RAM`）的虚拟网卡桥接上，未经过跨机房/跨可用区网络 RTT 与公网负载均衡器；
3. **结论边界**：上述数据验证的是 **LightClaw 后端 HTTP/SSE 协议栈、MySQL 8 连接池队列背压、`Idempotency-Key` 写入路径与单实例令牌桶限流开销**，不能直接等同于接入真实云端大模型 API 时的端到端生产 QPS。
