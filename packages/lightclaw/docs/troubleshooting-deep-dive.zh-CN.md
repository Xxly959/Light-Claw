# LightClaw 5 个真实踩坑与架构排查精讲

[返回仓库首页](../../../README.md) · [后端工程基建](backend-architecture.zh-CN.md) · [MySQL 8 数据库设计](database-schema.zh-CN.md) · [单/多实例 k6 压测报告](benchmark-loadtest.zh-CN.md) · [故障排查与运行边界](troubleshooting.zh-CN.md)

本文整理自 LightClaw 在 **HTTP/SSE 服务化压测、多实例并发扩展、进程崩溃恢复、异步断线续传、飞书真机联调** 中遇到的 5 个真实故障与性能瓶颈。每个案例均附源码定位、可复现数据、架构/时序图、工程取舍与面试口述话术，供排查复盘与白板推演参考。

---

## 总览矩阵

| 案例 | 线上/压测现象 | 根本原因 | 工程修复与保护机制 | 面试高频追问焦点 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 审计配额打满 Fail-Closed `503`** | 连续 ~21,000 次 `POST /messages` 后大面积返回 `503` | `LIGHTCLAW_AUDIT_MAX_BYTES` 默认 `16 MiB`；15s 内分片未满 24h 不淘汰，写满后 Fail-Closed 抛 `CriticalAuditError` | Compose 暴露 `LIGHTCLAW_AUDIT_MAX_BYTES` 按场景调节；生产维持小配额 Fail-Closed | 为什么宁可返回 `503` 也不自动淘汰或降级放行？ |
| **2. 连接池放大反而降速 & 双实例仅 +15.6%** | 10 核机 `pool=20`（`691.16`）低于 `pool=10`（`800.48`）；Nginx 2x 实例仅 +15.6% | 单线程事件循环 + `.writer.lock`/`fsyncSync` 审计锁竞争 + InnoDB 行锁拐点；无粘性路由反复触发跨实例 `fencing_token` 缓存失效 | 找到 `pool=10` 最优拐点；靠 Redis `fencing_token` 保正确性，配合对比实验区分 CPU 瓶颈与 I/O 缓存震荡 | 为什么加机器没翻倍？用什么数据证明不是锁代码 bug？ |
| **3. 推理中途 `SIGKILL` 双存储分裂** | MySQL 已写入 `user` 消息，`context.jsonl` 为空或缺少配对助手回复 | 推理前先落库保证用户输入可审计，强杀打断后 `messages` 与本地 `context.jsonl` 状态不一致 | 启动 `reconcileInterruptedSessions()` + 按需 `reconcileSingleSessionIfDangling()`；分布式模式下先非阻塞抢锁再补 `interrupted` | 多实例重启时全量扫描补偿为什么会误杀在途请求？ |
| **4. 异步 SSE 历史补发与实时切换防丢防重** | `GET /runs/:id/events` 断线重连后需无缝衔接 DB 历史与内存推流 | 先查 DB 再订阅会漏窗口帧，先推实时再查 DB 会乱序重帧，跨实例 Nginx 还会路由到无 `activeHandle` 节点 | **先落库拿自增 `event_id` 再广播**；同实例**先挂缓冲订阅再查 DB，按单调游标去重切流**；跨实例退化 `200 ms` DB 轮询 | 为什么不直接上 Redis Pub/Sub？怎么证明跨节点不丢事件？ |
| **5. 飞书扁平 `post` 发图拒收与群上下文边界** | 私聊发图提示不支持 `post`；图片 MIME 识别失真；`@` 占位符契约冲突 | 飞书接收事件的 `post` 为扁平 `{ title, content }`（无 `zh_cn` 包裹）；扩展名伪造导致 MIME 不一致；触发态与被动群聊 `@` 处理语义不同 | `resolvePostEnvelope` 兼容扁平/多语言两套 schema + 魔数嗅探 `detectImageMimeType`；仅被动群日志替换非 bot `@`，保触发态契约 | 如何定位平台文档和真实回调载荷的差异？怎么保证兼容旧契约？ |

---

## 案例 1：高并发压测打满 `LIGHTCLAW_AUDIT_MAX_BYTES`（`16 MiB`）触发 Fail-Closed `503`

### 1.1 现场现象与复现条件

- **复现条件**：在单实例 Docker Compose（`app` + `mysql:8.4`，`LIGHTCLAW_LLM_MODE=mock`）下运行 `grafana/k6` `POST /api/v1/sessions/:id/messages` 混合读写压测（40 VUs），未调整默认审计配额。
- **实测现象**：前置请求正常，当累计完成约 **21,000 次** `POST /messages` 后，后续写请求开始批量返回 HTTP `503 UPSTREAM_UNAVAILABLE`，并在控制目录 `.audit/` 下报错 `audit quota exceeded`。

### 1.2 调用链与熔断时序

```mermaid
sequenceDiagram
    participant K6 as "k6 压测端 (40 VUs)"
    participant Service as "HttpSessionService.executeRun"
    participant Agent as "agent.ts"
    participant Audit as "audit/storage.ts"
    participant Policy as "resource-policy.ts"

    K6->>Service: "POST /sessions/:id/messages"
    Service->>Agent: "runner.run(chatContext)"
    Agent->>Audit: "appendManagedAudit('runs.jsonl' / 'tool-calls.jsonl')"
    Audit->>Audit: "mkdir .writer.lock -> 超过 1 MiB 触发重命名分片"
    Audit->>Policy: "assertResourceCapacity(dir, bytes, 'audit')"
    Policy->>Policy: "pruneManagedResources(dir, 'audit')仅清理 > 24h 旧分片"
    Policy-->>Audit: "已用 > 16 MiB -> throw ResourceLimitError('audit quota exceeded')"
    Audit-->>Agent: "wrap -> CriticalAuditError"
    Agent-->>Service: "抛出 CriticalAuditError (L1346)"
    Service-->>K6: "catch caughtError -> 503 UPSTREAM_UNAVAILABLE"
```

### 1.3 根因剖析与源码定位

1. **分片轮转与配额统计口径**：每次 run 结束时，`appendManagedAudit()`（[audit/storage.ts](../src/audit/storage.ts#L71-L105)）在 `.audit/.writer.lock` 互斥下追加行并用 `fsyncSync` 刷盘；单个活跃文件超过 `AUDIT_SEGMENT_MAX_BYTES`（默认 `1 MiB`）时重命名为带时间戳的归档分片。随后调用 `assertResourceCapacity(directory, bytes, "audit")`（[resource-policy.ts](../src/resource-policy.ts#L78-L83)）统计目录下所有受管审计文件与归档分片的总字节数。
2. **保留期约束与 Fail-Closed 策略**：`pruneManagedResources()`（[resource-policy.ts](../src/resource-policy.ts#L62-L69)）仅清理修改时间早于 `AUDIT_RETENTION_HOURS`（默认 `24h`）的历史分片。15 秒压测内所有分片均处于活跃窗口内，不会被淘汰；当总占用突破 `LIGHTCLAW_AUDIT_MAX_BYTES` 默认上限 `16 MiB`（`16,777,216` 字节，[resource-policy.ts](../src/resource-policy.ts#L27-L32)）时，系统抛出 `ResourceLimitError`，被包装为 `CriticalAuditError`，最终在 [agent.ts](../src/agent.ts#L1345-L1348) 抛出并被 [session-service.ts](../src/http/session-service.ts#L1012-L1105) 映射为 `503 UPSTREAM_UNAVAILABLE`。

### 1.4 修复方案与工程取舍

- **修复方式**：在 [docker-compose.yml](../../../docker-compose.yml#L71) 与 [docker-compose.multi.yml](../../../docker-compose.multi.yml#L23) 中暴露环境变量 `LIGHTCLAW_AUDIT_MAX_BYTES: ${LIGHTCLAW_AUDIT_MAX_BYTES:-16777216}`；默认值保持保守安全的 `16 MiB`，压测脚本启动时按需调大至 `536870912`（`512 MiB`）。
- **为什么不改成“淘汰最新分片”或“Fail-Open 忽略审计报错”**：
  - **防日志洪泛擦除证据**：如果超限后按 FIFO 删除 24 小时内的热审计文件，攻击者只需发送大量无害请求即可洗掉之前的高危工具调用记录。
  - **可审计性优先于可用性**：对于能执行本地容器工具的 Agent，无法落盘审计证据时必须 Fail-Closed 拒绝对外继续执行。

### 1.5 脱稿口述与追问应答

- **三句话口述**：
  1. “第一次跑 k6 到两万多次请求后突然全变 `503`，查日志不是 MySQL 挂了，而是 `.audit` 目录写满了默认的 `16 MiB` 配额触发了 Fail-Closed 的 `CriticalAuditError`。”
  2. “因为系统为了防止刷日志洗白记录，只会自动清理 24 小时前的归档分片，15 秒压测内产生的分片全在保留期内，触发了配额硬上限。”
  3. “最后我们保留 `16 MiB` 作为生产默认安全线，仅把配额参数透出到 Compose 环境变量，在压测场景下按需显式调大到 `512 MiB`。”
- **高频追问**：*为什么压测暴露出来之前没在单元测试里发现？* -> 单元测试每次使用独立临时控制目录（几十 KB），且测试通常关心单次 Fail-Closed 语义，只有持续高并发长流才会把保留期内的分片堆满 `16 MiB`；这也直接说明了压测对默认资源配额标定的价值。

---

## 案例 2：10 核同机 `pool=20` 吞吐反降，与 Nginx 无粘性双实例仅提速 `+15.6%`

### 2.1 实测现象与对照数据

以下全部数据来自 Docker Desktop（`10 CPUs`、`8.32 GB` 内存、`mysql:8.4.13`、`redis:7-alpine`、`nginx:alpine`、3 轮 × `15s` 中位数，完整原始数据见 [benchmark-loadtest.zh-CN.md](benchmark-loadtest.zh-CN.md)）：

| 对照维度 | 配置组 | 中位 RPS | P50 / P99 (ms) | 连接池排队增量中位数 | 核心指标 |
| :--- | :--- | ---: | :--- | ---: | :--- |
| **实验 A（单实例连接池，40 VUs）** | `pool = 2` | 738.36 | 57.12 / 110.54 | 38,729 | 0% 5xx |
| **实验 A（单实例连接池，40 VUs）** | **`pool = 10`** | **800.48** | 51.59 / 112.92 | 41,995 | **吞吐最优，0% 5xx** |
| **实验 A（单实例连接池，40 VUs）** | `pool = 20` | **691.16** | 40.89 / 115.60 | 34,379 | 长尾升高、吞吐低于 `pool=10` |
| **实验 D（Nginx 40 VUs 混合读写）** | `1× app-1` | 721.79 | 18.84 / 143.74 | 14,558 | `app-1` 单核事件循环承压 |
| **实验 D（Nginx 40 VUs 混合读写）** | **`2× app-1 + app-2`** | **834.42 (+15.6%)** | 11.26 / 179.34 | **5,483** | 请求严格 50/50 均分（`6,323 / 6,322`），0% 5xx |
| **实验 E（双实例 Redis 限流，20 VUs）** | `rateLimit = OFF` vs `ON` | 12,992.10 -> **25,095.51** | `ON`: 0.59 / 1.70 | 35,163 -> **0** | 双实例合计 `2xx` 精确收敛 `329` 次 |

### 2.2 双实例缓存失效与资源竞争链路

```mermaid
flowchart LR
    K6["k6 40 VUs (60 会话)"] --> Nginx["Nginx upstream 轮询 (无 Sticky)"]
    Nginx -->|"请求 1 (token=10)"| App1["app-1 (Node 单线程)"]
    Nginx -->|"请求 2 (token=11)"| App2["app-2 (Node 单线程)"]

    App1 -->|"检查 localToken !== freshSession.lastFencingToken"| Evict1["evictLocalRunner + 重读 context.jsonl"]
    App2 -->|"检查 localToken !== freshSession.lastFencingToken"| Evict2["evictLocalRunner + 重读 context.jsonl"]

    Evict1 --> SharedVol["同机共享卷 workspace I/O 竞争"]
    Evict2 --> SharedVol
    App1 --> SharedDB["同机单 MySQL 8.4 + 单 Redis + 宿主 10 CPU"]
    App2 --> SharedDB
```

### 2.3 根因剖析与源码定位

1. **为什么 `pool=20` 低于 `pool=10`**：
   - `pool=2` 到 `pool=10` 时连接并发度提升，RPS 上升 8.4%（`738.36` -> `800.48`）。
   - 继续加到 `pool=20` 后，虽然首端等连接时间变短（P50 从 `51.59 ms` 降到 `40.89 ms`），但同一单进程 Node.js 实例每次 run 仍要经过 `.audit/.writer.lock` 目录互斥与 `fsyncSync` 串行刷盘（[audit/storage.ts](../src/audit/storage.ts#L51-L98)），叠加 20 路并发下 InnoDB 行锁/页锁争用和 10 核宿主上下文切换开销，导致 P99 升至 `115.60 ms`、总体吞吐回落到 `691.16 RPS`。
2. **为什么双实例没有线性翻倍、只提升了 `+15.6%`**：
   - **跨实例 `fencing_token` 缓存驱逐**：[deploy/nginx.conf](../../../deploy/nginx.conf#L1-L5) 采用默认轮询（未配会话粘性）。同一个会话的连续请求交替打到 `app-1` 和 `app-2` 时，[session-service.ts](../src/http/session-service.ts#L875-L885) 检查本地 `lastSessionFencingTokens.get(sessionId)`，发现已被另一实例推进，立即调用 `evictLocalRunner()` 释放旧 `AgentRunner` 并从共享目录重新解析 `context.jsonl`。
   - **同机共用瓶颈资源**：`app-1`、`app-2`、MySQL、Redis 与 `k6` 全部跑在同一个 10 核容器宿主机上，共享单实例 MySQL、单实例 Redis 与同一块磁盘的同步刷盘通道。
   - **正向证据排除锁/限流 Bug**：把连接池排队减半后，实验 E（双实例 Redis Lua 限流，20 VUs）中两实例 `2xx` 精确收敛到与单实例实验 B 完全一致的 `329` 次，且 DB 排队从 `35,163` 直接降到 `0`；实验 F 验证双实例可稳态承载 **200 路并发 SSE 长连接 0% 失败**。

### 2.4 工程取舍（Trade-off）

- **压测为什么故意不用 Sticky Session**：如果在 Nginx 层开启 `ip_hash` 或按 header 粘性，跨实例 `fencing_token` 校验和 `context.jsonl` 驱逐重载通路几乎不会被高并发打穿；压测故意保持无粘性轮询，就是为了在真实流量下验证并发正确性（0% 数据错乱与 0% 5xx）。
- **生产建议**：线上在保留 `fencing_token` 兜底的前提下，在反代层按 `session_id` 做一致性哈希路由，让正常请求尽量命中同一节点内存缓存，节点扩缩容或宕机漂移时仍由数据库 `fencing_token` 兜底。

### 2.5 脱稿口述与追问应答

- **三句话口述**：
  1. “在 10 核同机 k6 压测里，我们观测到两个反直觉现象：连接池从 10 扩到 20 吞吐反而掉到 691 RPS；Nginx 加到 2 个应用实例只提速了 15.6%。”
  2. “根因定位下来是两层：单实例下节点内的同步审计 `fsync` 锁加上 InnoDB 锁竞争在 10 连接就已经拐点了；双实例因为故意没做粘性路由，同一会话反复在两个节点间触发 `fencing_token` 缓存失效和重读 `context.jsonl`，同时还共享同一台宿主机的 MySQL 和磁盘 IO。”
  3. “为了验证不是分布锁或限流有 Bug，我们对比了共享 Redis Lua 限流组和 200 路 SSE 组：双实例严格 50/50 分流下总放行量精确收敛在 329 次、DB 排队降到 0、SSE 全程零失败；线上只需按 `session_id` 加粘性哈希就能把跨实例缓存抖动降下来，同时保留 `fencing_token` 做容灾兜底。”

---

## 案例 3：推理中途 `SIGKILL` 造成 SQL `messages` 与 `context.jsonl` 分裂的补偿设计

### 3.1 现场问题与双存储现状

LightClaw HTTP 会话同时维护两份持久化状态：
1. **关系型库 `messages` 表**（MySQL / SQLite）：支撑认证用户会话查询、Keyset 游标分页、计费汇总与幂等关联。
2. **工作区文件 `<workDir>/http-<sessionId>/context.jsonl`**（由上游 `SessionManager` 维护）：承载发往 LLM 的完整上下文消息序列与 Compaction 压缩边界。

**故障场景**：`executeRun()` 在调用大模型推理之前先执行 `appendMessage("user")` 写入数据库（保证用户输入在系统崩溃后不静默丢失），随后节点收到 `SIGKILL` / 宿主机掉电或 OOM 强杀。重启后数据库最后一条消息是悬空的 `role='user'`，而 `context.jsonl` 要么只停留在旧状态，要么在“首轮崩溃”时因为 `SessionManager` 尚未触发落盘而根本不存在。

### 3.2 崩溃恢复与分布锁防误杀时序

```mermaid
sequenceDiagram
    participant App1 as "app-1 (持有 session S1)"
    participant App2 as "app-2 (刚重启启动)"
    participant Redis as "Redis 分布式锁"
    participant MySQL as "MySQL (sessions / messages / session_runs)"
    participant FS as "共享 context.jsonl"

    Note over App1: "正常持有 S1 锁，正在流式推理"
    App2->>MySQL: "listInterruptedSessionCandidates() 查到尾部是 user 的会话"
    loop "逐个候选会话"
        App2->>Redis: "tryAcquire(sessionId) 非阻塞抢锁"
        alt "S1 正在被 app-1 执行 (抢锁失败)"
            Redis-->>App2: "null"
            App2->>App2: "跳过 S1，绝不误伤在途会话"
        else "无活跃持有者 (崩溃残留，抢锁成功 + fencingToken)"
            Redis-->>App2: "lease(fencingToken)"
            App2->>MySQL: "TX: FOR UPDATE + fencingToken 校验 -> 补写 assistant(stop_reason='interrupted') + 清理 in_progress 幂等锁"
            App2->>FS: "syncContextAfterInterruptedReconcile() 补齐首轮 user 与 aborted assistant"
            App2->>Redis: "lease.release()"
        end
    end
    App2->>MySQL: "markExpiredRunsInterrupted(now, includeUnexpired=false)"
```

### 3.3 根因剖析与源码定位

1. **为什么必须在推理前落库 `user` 消息**（[session-service.ts](../src/http/session-service.ts#L890-L909)）：如果等到模型回复完成再一起写 `user + assistant`，节点在中途崩溃会导致用户发出过且可能已经产生侧效应（或已扣除上游额度）的请求彻底从审计库中消失。代价就是强杀窗口下会出现“只有 `user`、没有 `assistant`”的悬空状态。
2. **多实例下不能全表直接补偿**（[session-service.ts](../src/http/session-service.ts#L1246-L1283)）：
   - 单实例模式下，持有宿主机唯一 `instance.lock` 即可确定没有其他进程运行，可以直接调用 `reconcileInterruptedSessions()` 全量补偿并把未终态 `session_runs` 标记为 `interrupted`。
   - **多实例模式下**，任意一个新启动的 `app-2` 查到的“最后一条是 `user`”，可能只是 `app-1` **正在流式推理还没写完助手消息**。因此分布式模式下先查候选集 `listInterruptedSessionCandidates()`，再对每个会话调用非阻塞 `sessionLock.tryAcquire()`：抢不到锁说明别的实例正在跑，直接跳过；抢到锁后再带着 `lease.fencingToken` 进数据库事务做 `FOR UPDATE` 二次核验（[mysql-store.ts](../src/storage/mysql-store.ts#L873-L945)、[sqlite-store.ts](../src/storage/sqlite-store.ts#L1279-L1350)）。
3. **首轮崩溃时的 `context.jsonl` 空文件陷阱**（[session-service.ts](../src/http/session-service.ts#L1204-L1240)）：第 1 轮在助手回复到达前就被强杀时，`SessionManager` 还没有来得及落盘创建 `context.jsonl`。如果 `syncContextAfterInterruptedReconcile()` 只补一条 `assistant`，下次对话从空文件恢复时上下文就会缺失用户那句话。因此显式判断 `if (loaded.messages.length === 0)` 先补回 `user` 消息，再追加 `stopReason: "aborted"` 的系统占位助手记录，确保后续每轮模型上下文严格保持 `user / assistant` 交替。
4. **运行态按需兜底**：即使后台集群长期未重启，当客户端调用 `GET /api/v1/runs/:id` 或 `GET /api/v1/runs/:id/events` 发现 run 的 `lease_expires_at <= now` 时，也会按需触发 `markRunInterruptedIfLeaseExpired` + `reconcileSingleSessionIfDangling()`（[session-service.ts](../src/http/session-service.ts#L691-L714)）原子收口，并将遗留的 `in_progress` 幂等键清理掉允许客户端安全重试。

### 3.4 诚实的工程边界（Trade-off）

- 如 [backend-architecture.zh-CN.md](backend-architecture.zh-CN.md#L73-L76) 所述：数据库写受 `last_fencing_token` 行锁与事务回滚强保护，但 `context.jsonl` 是宿主机/共享卷上的文件追加写，不具备跨进程文件+数据库两阶段事务原子性；在进程发生超过锁 `ttlMs`（默认 `30s`）的极端长 STW 暂停且刚好处于文件写瞬间时，仍存在极短的毫秒级并发追加残留窗口，不可声称普通 POSIX 追加写达到数据库级强原子一致性。

### 3.5 脱稿口述与追问应答

- **三句话口述**：
  1. “为了保证用户输入不因崩溃静默丢失，我们选择推理前先把 `user` 落库；这就带来 `SIGKILL` 后数据库里有悬空 `user`、而本地 `context.jsonl` 没对齐甚至首轮压根没建文件的问题。”
  2. “我们在启动核对和按需查询两条路径上做了补偿：对齐补写一条 `stop_reason='interrupted'` 的助手记录和上下文占位，顺便清理卡死的 `in_progress` 幂等键让调用方能立即重试。”
  3. “多实例重启时有个关键细节——不能看见尾部是 `user` 就直接补偿，否则会把正在别的实例上流式输出中的请求误杀掉；所以必须逐个尝试非阻塞的 Redis `tryAcquire` 并携带 `fencingToken` 进库再做 `FOR UPDATE` 二次核验。”

---

## 案例 4：异步 SSE（`GET /runs/:id/events`）历史补发切换到实时推流防丢帧、防重帧

### 4.1 架构背景与问题切面

异步接口 `POST /api/v1/sessions/:id/runs` 立即返回 `202 Accepted` 与 `run_id`，客户端独立连接 `GET /api/v1/runs/:id/events`（断线重连携带 `Last-Event-ID` 或 `?last_event_id=`）订阅流式进展：
1. 如果先把每个 LLM token 直接 `INSERT` 数据库，会产生严重写放大；如果只在内存吐流不落库，断线重连或跨实例切换时就会丢历史、且内存与数据库 `event_id` 对不上号。
2. 订阅连接切入的瞬间，run 可能已经吐了 10 帧到数据库，正在吐第 11 帧到内存：
   - **先查 DB、再挂内存订阅**：查询结束到注册订阅之间的异步间隙会**永久漏掉**中间几帧；
   - **先挂内存订阅、再查 DB**：查到的历史帧与订阅缓冲帧**必然重叠、顺序错乱**。
3. Nginx 轮询模式下，重连请求的 `GET /runs/:id/events` 很可能被分配到**并没有执行该任务的 `app-2` 节点**。

### 4.2 先缓冲再补库、单调游标切流时序

```mermaid
sequenceDiagram
    participant Run as "executeRun (app-1)"
    participant Persister as "RunEventPersister"
    participant DB as "session_run_events"
    participant Sub1 as "subscribeRunEvents (app-1 同节点)"
    participant Sub2 as "subscribeRunEvents (app-2 跨节点)"

    Run->>Persister: "pushDelta(token) 累积到 >= 32 字符或 >= 100ms"
    Persister->>DB: "TX: FOR UPDATE session_runs.last_event_id + INSERT event_id"
    DB-->>Persister: "返回严格单调 event_id=N"
    Persister-->>Run: "触发 onPersisted({ id: N, event, data }) 推送 activeHandle.subscribers"

    Note over Sub1: "同实例重连 (带着 cursorEventId)"
    Sub1->>Run: "1. 先注册 subscriber (liveReady=false 进 buffered[])"
    Sub1->>DB: "2. drainDb() 查询 event_id > cursorEventId"
    Sub1->>Sub1: "3. 过滤重复并推进 cursorEventId -> 重放 buffered[] 同样做 id <= cursor 检查"
    Sub1->>Sub1: "4. 切换 liveReady=true 直接推流 -> done 后再次 drainDb() 兜底"

    Note over Sub2: "跨实例重连 (app-2 无 activeHandle)"
    loop "每 LIGHTCLAW_RUN_POLL_MS (默认 200ms)"
        Sub2->>DB: "listRunEvents(runId, cursorEventId, 200)"
        Sub2->>Sub2: "emitFrame(id > cursorEventId) 直至终态 done / error"
    end
```

### 4.3 核心不变量与源码定位

1. **先落库拿 `event_id`、后通知订阅者**（[session-service.ts](../src/http/session-service.ts#L325-L401)）：`RunEventPersister` 用单一串行 `writeChain` 把碎片 token 增量按 `LIGHTCLAW_RUN_DELTA_FLUSH_CHARS=32` 和 `LIGHTCLAW_RUN_DELTA_FLUSH_MS=100` 双阈值合并，通过 `appendRunEvent()`（[mysql-store.ts](../src/storage/mysql-store.ts#L1076-L1118)、[sqlite-store.ts](../src/storage/sqlite-store.ts#L1661-L1695)）在事务内 `SELECT last_event_id FOR UPDATE`（SQLite 用 `BEGIN IMMEDIATE`）分配唯一递增 `event_id` 并插入 `(run_id, event_id)`，**commit 成功之后才执行 `onPersisted(frame)` 广播给所有订阅者**。这从源头上保证了 DB 中的事件序列与内存推流的帧序列、编号完全一致。
2. **先挂缓冲订阅、再查 DB、单调游标切流**（[session-service.ts](../src/http/session-service.ts#L612-L676)）：
   - 先把 `subscriber` 挂载到 `activeHandle.subscribers`（初始 `liveReady = false`，新到帧只写入局部数组 `buffered[]`）。
   - 执行 `await drainDb()` 批量拉取 `event_id > cursorEventId` 并通过 `emitFrame()` 严格检查 `if (frame.id <= cursorEventId) return; cursorEventId = frame.id;`。
   - 再把 `buffered[]` 全量过一遍 `emitFrame()`（重叠的旧帧会被 `<= cursorEventId` 精确过滤，新帧无缝递增续接）。
   - 将 `liveReady = true`，此后由实时回调直通 `emitFrame()`；等待终态结束后再执行一次 `await drainDb()` 兜底收口。
3. **SSE 标准 `id:` 帧与断流解耦**（[ops/server.ts](../src/ops/server.ts#L880-L899), [L1193-L1236](../src/ops/server.ts#L1193-L1236)）：每次下发 `id: <event_id>\nevent: ...\ndata: ...\n\n`，让客户端与浏览器原生 `EventSource` 自动记住最新偏移量；客户端断开连接只中止 `subscribeRunEvents` 订阅循环，绝不 `abort` 正在运行后台任务的 `executeRun()`。
4. **跨实例 DB 轮询降级**（[session-service.ts](../src/http/session-service.ts#L678-L689)）：若 `activeRuns.get(runId)` 未命中（请求打到另一实例或任务已终态），平滑降级为按 `LIGHTCLAW_RUN_POLL_MS`（默认 `200 ms`）递增游标轮询数据库，同时在轮询过程中按需检查租约过期触发 `interrupted` 终态。

### 4.4 工程取舍：为什么没有引入 Redis Pub/Sub 或 Kafka？

- **Redis Pub/Sub 是非持久化的**：即便接入了 Pub/Sub，新连上的客户端依然要“先挂 Pub/Sub 缓冲 -> 再查数据库 `session_run_events` 历史 -> 再按递增 `event_id` 去重切流”，而且还额外增加了断网丢订阅、Redis 消息积压与单事件双写一致性心智负担。
- **可控轮询换取零 MQ 运维复杂度**：在多实例同库部署、事件已按 32 字符 / 100 ms 合并落库的架构下，本机推流零延迟，跨实例以 200 ms 增量游标读索引 `(run_id, event_id)` 成本可控，整体架构保持只需 MySQL + Redis 即可水平扩展。

### 4.5 脱稿口述与追问应答

- **三句话口述**：
  1. “断线续传的核心是保证 DB 里的 `event_id` 和内存实时推流共用同一把严格递增尺子，所以我们设计了 `RunEventPersister`，先合并 32 字符或 100ms 的增量在事务里落库拿自增 `event_id`，commit 成功了再广播内存订阅者。”
  2. “同实例切流时，如果先查库再订阅会丢中间帧，先推流再查库会重放乱序；我们的顺序是‘先以 `liveReady=false` 挂好本地缓冲订阅 -> 扫库补历史 -> 用单调递增的 `cursorEventId` 过滤着重放缓冲区 -> 切回实时态’。”
  3. “遇到 Nginx 把重连路由到没跑这个任务的节点时，本地找不到 `activeHandle` 就平滑降级成按 `event_id > cursor` 每 200ms 轮询数据库，省掉整套 MQ/PubSub 运维组件的同时照样做到跨节点不丢不重。”

---

## 案例 5：飞书客户端发图走扁平 `post` 协议拒收，及群聊 `@` 上下文边界定位

### 5.1 实机反馈的两个真实现象

1. **私聊直接发图被拒**：用户在飞书私聊窗口发送带文字或图片消息时，机器人回复 `当前不支持或无法解析此消息类型：post；未接收为Agent任务。请发送文本、文件或图片。`
2. **群聊不 `@` 发言后再 `@` 机器人无法接梗**：用户在群内先不 `@` 机器人发一条消息，随后 `@机器人 你觉得呢`，机器人在多轮验证初期无法结合上一句群体讨论作答；同时发现修复过程极易误伤触发态 `@_user_*` 原文契约。

### 5.2 消息分支与协议解析流

```mermaid
flowchart TD
    Msg["飞书 im.message.receive_v1 事件"] --> Check{"chat_type !== p2p 且未 @bot?"}
    Check -->|"是: 群聊被动上下文"| Passive["seenPassiveMessageIds 去重 (上限 2000) / resolveNonBotMentions 还原他人昵称 / 静默写 log.jsonl"]
    Check -->|"否: 私聊或群聊 @bot 触发"| ParseType{"message_type === 'post'?"}
    ParseType -->|"是"| PostEnv["resolvePostEnvelope 兼容扁平 { title, content } 与 { zh_cn / en_us / ja_jp }"]
    PostEnv --> ResExtract["提取 img/media 资源 (最多 10 个) + text/md/a/at 文本"]
    ParseType -->|"否: text / image / file"| StdExtract["textOfContent 或 file_key/image_key"]
    ResExtract --> TriggerMentions["仅 stripAtTags(rawText, botMentionKeys), 保留非 bot @_user_* 契约"]
    StdExtract --> TriggerMentions
    TriggerMentions --> Sniff["download 后 detectImageMimeType 魔数嗅探 (PNG / JPEG / GIF / WebP)"]
    Sniff --> ModelCheck{"当前模型支持 image 输入?"}
    ModelCheck -->|"是"| Vision["Base64 + 真实魔数 MIME 注入多模态消息"]
    ModelCheck -->|"否 (纯文本模型)"| Fallback["注入 chat_attachments 路径由工具读取"]
```

### 5.3 根因剖析与源码定位

1. **文档与 `im.message.receive_v1` 入站实际载荷错位**：
   - 飞书发送富文本（发送 API）常用 `{ zh_cn: { title, content } }` 多语言包裹结构，但飞书桌面/移动端发送“图文混排或截图”时，长连接回调推送下来的 `message_type` 为 `"post"`，且 `message.content` 往往是**去掉了语言外层、直接扁平化的 `{ title, content: [[{ tag: "img", image_key }]] }`**。
   - 旧解析逻辑只识别语言包裹或普通 `"image"` 消息，导致扁平 `post` 返回空并被判为不支持类型。修复方案在 [feishu.ts](../src/feishu.ts#L94-L176) 新增 `resolvePostEnvelope` 同时兼容扁平结构与 `{ zh_cn, en_us, ja_jp }` 包裹结构，并从 `img` / `media` 节点提取附件资源（单条上限 `MAX_POST_RESOURCES = 10`）。
2. **合成后缀与非多模态模型兜底**：
   - 飞书 `post` 内的 `img` 节点仅返回 `image_key` 而不携带原始文件名，本地暂存默认为 `image-1.png`。若用户实际发送的是 JPEG/WebP 图片，仅凭扩展名传 `image/png` 会被模型接口校验拒绝。因此在 [run-presenter.ts](../src/run-presenter.ts#L19-L55) 实现 `detectImageMimeType()` 读取文件头魔数覆盖真实 MIME（PNG/JPEG/GIF/WebP），并在 [agent.ts](../src/agent.ts#L1185-L1217) 对不支持 `image` 输入的纯文本模型自动补充 `<chat_attachments>` 本地路径提示。
3. **群聊被动上下文采集与平台权限、契约隔离**：
   - 群聊开启被动上下文要求飞书开放平台显式具备**获取群组中所有消息**权限（`im:message.group_msg`），否则平台长连接压根不会把未 `@bot` 的群发言推给客户端（会在无报错下静默缺失）。
   - 修复初期把 `resolveNonBotMentions` 同时作用到被动记录和触发 `@bot` 消息时，触发态回归测试 [platform-contract.test.ts](../test/platform-contract.test.ts#L1104) 立即报错失败——因为系统原有契约明确约定“被 `@` 触发的正文中仅移除机器人的 `@_user_1` 占位符，保留其他人的 `@_user_10` 占位符”。因此将 `resolveNonBotMentions` 严格收敛到被动群聊日志分支（[feishu.ts](../src/feishu.ts#L815-L841)，配合 `seenPassiveMessageIds` 去重），触发分支严格保持 `stripAtTags(rawText, botMentionKeys)`（[feishu.ts](../src/feishu.ts#L855)）。

### 5.4 脱稿口述与追问应答

- **三句话口述**：
  1. “真机在飞书私聊里发图直接被拒，抓回调才发现桌面端发图有时候走的是 `post` 类型，而且长连接下发的结构比发送文档少了一层 `zh_cn` 包裹，是一个扁平 `{ title, content }`。”
  2. “把扁平 `post` 和语言包裹两种 schema 兼容之后还遇到第二个坑：`img` 节点没有原始后缀，默认按 `.png` 命名会导致模型校验图片格式失败，所以加了魔数嗅探真实识别 PNG/JPEG/GIF/WebP，同时给纯文本模型保留了附件路径回退。”
  3. “群里同步上下文时还顺手守住了一个现有契约：先确认飞书必须开通 `im:message.group_msg` 才能收到未 `@` 消息，再把 `@用户名` 还原严格限制在只写 `log.jsonl` 的被动群聊分支里，被 `@` 触发的任务分支保留原有 `stripAtTags` 契约，避免破坏回归测试。”
