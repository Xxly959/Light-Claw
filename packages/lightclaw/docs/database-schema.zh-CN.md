# LightClaw 数据库设计、两份存储边界与 EXPLAIN 实测文档

本文档记录 LightClaw 第一阶段引入的 **MySQL 8 / SQLite 双模式持久化设计**、与模型上下文文件 `context.jsonl` 的存储边界、InnoDB 事务/行锁/MVCC 并发控制机制，以及真实 **MySQL 8.4.13** 和 **SQLite WAL** 的 `EXPLAIN` 索引执行计划输出。

---

## 1. 两份存储的职责边界（SQL vs `context.jsonl`）

LightClaw 采用“**执行上下文文件 + 关系型外部历史/计费表**”的双存储分离架构：

| 存储载体 | 路径 / 表名 | 权威职责 | 写入时机 |
| :--- | :--- | :--- | :--- |
| **通道上下文文件** | `<workDir>/http-<session_id>/context.jsonl` | 模型推理时的多轮对话上下文（含工具调用与 toolResult） | `AgentSession.prompt()` 推理过程中按 turn 增量追加 |
| **关系型会话/消息表** | `sessions` / `messages`（MySQL 8 或 SQLite） | 对外 REST API 历史查询、多用户归属鉴权、Token 与 USD 成本计费、状态审计 | 1. 用户消息在推理**前**入库<br>2. 助手消息在推理**后**入库；失败或断流写入 `stop_reason = 'error' \| 'aborted'` |

### 删除一致性
`DELETE /api/v1/sessions/:id` 会依次执行：
1. 校验 `sessions.id` 属于当前认证 `user_id`；
2. 中止该会话的在途推理（`AbortController.abort()`）并等待串行队列排空；
3. 释放内存缓存中的 `AgentRunner` 与 `IdleResourceCache` 状态；
4. `DELETE FROM sessions WHERE id = ? AND user_id = ?`（通过外键 `ON DELETE CASCADE` 级联删除 `messages`）；
5. 删除 `<workDir>/http-<session_id>/` 与 `<controlDir>/http-<session_id>/` 目录。

---

## 2. ER 图与表结构设计

```mermaid
erDiagram
    sessions ||--o{ messages : "session_id -> id (ON DELETE CASCADE)"
    schema_migrations {
        INT version PK
        VARCHAR filename
        CHAR checksum
        DATETIME applied_at
    }
    sessions {
        CHAR id PK "UUID (CHAR 36)"
        VARCHAR user_id "Owner user_id"
        VARCHAR title
        VARCHAR model_provider
        VARCHAR model_id
        INT message_count
        BIGINT total_input_tokens
        BIGINT total_output_tokens
        DECIMAL total_cost_usd
        DATETIME created_at
        DATETIME updated_at
    }
    messages {
        BIGINT id PK "AUTO_INCREMENT clustered PK"
        CHAR session_id FK
        VARCHAR user_id
        INT seq "Per-session monotonic sequence"
        ENUM role "user | assistant | system | tool"
        MEDIUMTEXT content
        VARCHAR request_id
        VARCHAR model_id
        INT input_tokens
        INT output_tokens
        DECIMAL cost_usd
        VARCHAR stop_reason
        DATETIME created_at
    }
```

### 字段、主键与索引选型说明

1. **`sessions` 主键 `CHAR(36)` 与联合索引 `idx_sessions_user_updated (user_id, updated_at DESC, id DESC)`**：
   - 会话创建频率远低于消息写入频率，`UUID` 对外隐藏单调递增业务总量；
   - 按用户分页列会话时，联合索引满足最左前缀 `user_id = ?` 且排序键与索引顺序 `(updated_at DESC, id DESC)` 完全一致，**消除 `Using filesort`**，同时用 `(updated_at, id)` 双字段键集游标（Keyset Pagination）替代 `OFFSET`，避免深分页扫描丢弃行。
2. **`messages` 聚簇主键 `BIGINT UNSIGNED AUTO_INCREMENT`**：
   - InnoDB 主键即聚簇索引，使用自增整数保证顺序追加写，避免用随机 UUID 作为主键导致高频 B+ 树中间页分裂（Page Split）。
3. **唯一联合索引 `uk_messages_session_seq (session_id, seq)`**：
   - 同时承担两项职责：**物理防并发序号冲突** + **按 `session_id` 与游标 `seq > ?` 升序范围扫描历史**；
   - **未在 `messages` 增建 `(user_id, session_id, seq)` 冗余索引**：HTTP API 读写前均已通过 `sessions` 主键校验 `id = ? AND user_id = ?` 确认归属，随后直接以 `session_id = ?` 查询 `messages` 即可精准走 `uk_messages_session_seq`，省去一条高频写入二级索引的维护成本。
4. **控制面辅助表（SQLite WAL）**：
   - 本地制御面另保存 `tool_audit_events`、`run_events`、`inbox_ledger`、`channel_leases`、`archive_files`、`archive_chunks` / `archive_chunks_fts`（详见 [backend-architecture.zh-CN.md](./backend-architecture.zh-CN.md)）。

---

## 3. MySQL 8 InnoDB 事务、行锁与 MVCC 并发模型

- **默认隔离级别 `REPEATABLE READ` + 单一悲观行锁策略**：
  - 同会话并发追加消息时，`MysqlSessionRepository.appendMessage` 开启显式事务，首先执行：
    ```sql
    SELECT id, message_count FROM sessions WHERE id = ? AND user_id = ? FOR UPDATE
    ```
  - 该语句在 `PRIMARY` 聚簇索引上对单行 `sessions` 记录加 **排他记录锁（X Record Lock）**，从而：
    1. 原子校验会话存在且归属当前 `user_id`；
    2. 将同一会话的并发写请求严格串行化，基于最新的已提交 `message_count` 计算 `seq = message_count + 1`，再执行 `INSERT INTO messages` 与 `UPDATE sessions` 累加 `message_count`、`total_input_tokens`、`total_output_tokens`、`total_cost_usd` 并 `COMMIT`。
  - 项目不再额外堆叠无明确业务入口的 `version` 乐观锁字段（若后续增加 `PATCH /sessions/:id` 标题修改并发覆盖检测，再按 `If-Match` / ETag 扩展）。
- **读写无锁冲突（MVCC 快照读）**：
  - `GET /api/v1/sessions` 与 `GET /api/v1/sessions/:id/messages` 均使用普通 `SELECT`（一致非锁定快照读），通过 InnoDB Undo Log 多版本链读取最近一致快照，不会被正在推理/落库中的写事务 `FOR UPDATE` 阻塞。
- **连接池与迁移治理**：
  - 使用 `mysql2/promise` 的 `createPool`（`waitForConnections: true`、`connectionLimit`、`queueLimit`、`enableKeepAlive: true`、`timezone: "Z"`、`decimalNumbers: true`），避免每次请求建连开销，并在 `/readyz` 执行 `SELECT 1` 探活。
  - [001_sessions_messages.sql](../migrations/mysql/001_sessions_messages.sql) 由 `schema_migrations` 记录版本号与文件 `SHA-256` 校验和，事务化幂等执行并在历史迁移被篡改时 Fail-Closed 拒绝启动。

---

## 4. 多用户 HTTP 模式下的工具安全边界说明

- 在飞书/Slack 个人/团队群聊场景中，`LIGHTCLAW_TRUSTED_USER_IDS` 为空时默认视为 `trusted`（保留原有行为）。
- 当开启 `LIGHTCLAW_TRANSPORT=http` 对外提供多用户 API 时，[trust.ts](../src/policy/trust.ts) 与 [agent.ts](../src/agent.ts) 通过 `defaultUntrusted` 将未显式列入 `LIGHTCLAW_TRUSTED_USER_IDS` 的 HTTP 用户**默认定级为最低信任级别 `untrusted`**，并继续复用既有的确定性工具策略引擎（[decide.ts](../src/policy/decide.ts)）：
  - `exec`（`bash`）、`fs:write`（`write`/`edit`）、`upload`（`attach`）及外部 MCP 能力（`mcp:read`/`mcp:write`）在 `untrusted` 级别下默认触发人工审批拦截（非交互式 HTTP 运行态没有人工聊天批准通道，等效于阻断执行并记录 `tool_audit_events`）；
  - **多用户部署风险提示**：若运维方在多租户 HTTP 环境下放开 `LIGHTCLAW_TRUSTED_USER_IDS` 或配置 `LIGHTCLAW_POLICY_MODE=off`，且未启用 `--sandbox=docker:<name>` 频道级容器隔离，不同用户会话在同一宿主机工作区或同一共享容器内可能通过工具访问宿主机/其他频道文件，生产多租户务必保持默认 `untrusted` + 只读策略或配合每会话隔离容器。

---

## 5. 核心查询 `EXPLAIN` 实测输出

以下输出均通过脚本 [verify-db-explain.mjs](../scripts/verify-db-explain.mjs) 在预置 **5 用户 / 100 会话 / 1,000 消息** 并执行 `ANALYZE TABLE sessions, messages` 后实时采集（零估算或手写编造）。

### 5.1 MySQL 8.4.13 实测输出（`mysql Ver 8.4.13 for Linux on aarch64`）

复现命令：

```bash
LIGHTCLAW_MYSQL_HOST=127.0.0.1 LIGHTCLAW_MYSQL_PORT=13306 LIGHTCLAW_MYSQL_USER=root LIGHTCLAW_MYSQL_PASSWORD=lightclaw LIGHTCLAW_MYSQL_DATABASE=lightclaw \
  npx tsx packages/lightclaw/scripts/verify-db-explain.mjs --driver=mysql
```

#### Q1：按 `user_id` 查询会话首页（`ORDER BY updated_at DESC, id DESC LIMIT 21`）
- `type`: `ref` | `possible_keys`: `idx_sessions_user_updated` | `key`: `idx_sessions_user_updated` | `key_len`: `514` | `ref`: `const` | `rows`: `20` | `filtered`: `100` | `Extra`: `null`（索引天然有序，无 `Using filesort`）
```text
-> Limit: 21 row(s)  (cost=2.75 rows=20)
    -> Index lookup on sessions using idx_sessions_user_updated (user_id='explain_user_0')  (cost=2.75 rows=20)
```

#### Q2：会话列表 Keyset 游标翻页（无 `OFFSET`）
- `type`: `range` | `key`: `idx_sessions_user_updated` | `key_len`: `665` | `rows`: `11` | `filtered`: `100` | `Extra`: `Using index condition`
```text
-> Limit: 21 row(s)  (cost=5.46 rows=11)
    -> Index range scan on sessions using idx_sessions_user_updated over (user_id = 'explain_user_0' AND updated_at = '2026-12-05 09:44:52.327' AND '068c2d49-9f3a-433d-9687-aa2e586f7724' < id) OR (user_id = 'explain_user_0' AND '2026-12-05 09:44:52.327' < updated_at), with index condition: ((sessions.user_id = 'explain_user_0') and ((sessions.updated_at < TIMESTAMP'2026-12-05 09:44:52.327') or ((sessions.updated_at = TIMESTAMP'2026-12-05 09:44:52.327') and (sessions.id < '068c2d49-9f3a-433d-9687-aa2e586f7724'))))  (cost=5.46 rows=11)
```

#### Q3：事务追加前归属校验与行锁（`WHERE id = ? AND user_id = ? FOR UPDATE`）
- `type`: `const` | `possible_keys`: `PRIMARY,idx_sessions_user_updated` | `key`: `PRIMARY` | `key_len`: `144` | `ref`: `const` | `rows`: `1` | `filtered`: `100`
```text
-> Rows fetched before execution  (cost=0..0 rows=1)
```

#### Q4：单会话消息历史游标翻页（`WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT 51`）
- `type`: `range` | `possible_keys`: `uk_messages_session_seq` | `key`: `uk_messages_session_seq` | `key_len`: `148` | `rows`: `6` | `filtered`: `100` | `Extra`: `Using index condition`
```text
-> Limit: 51 row(s)  (cost=2.96 rows=6)
    -> Index range scan on messages using uk_messages_session_seq over (session_id = '068c2d49-9f3a-433d-9687-aa2e586f7724' AND 4 < seq), with index condition: ((messages.session_id = '068c2d49-9f3a-433d-9687-aa2e586f7724') and (messages.seq > 4))  (cost=2.96 rows=6)
```

### 5.2 SQLite WAL 实测输出（零依赖本地模式）

复现命令：

```bash
TMPDIR=/private/tmp npx tsx packages/lightclaw/scripts/verify-db-explain.mjs --driver=sqlite
```

| 查询 | `EXPLAIN QUERY PLAN` 实测结果 |
| :--- | :--- |
| Q1（会话首页） | `SEARCH sessions USING INDEX idx_sessions_user_updated (user_id=?)` |
| Q2（会话游标翻页） | `SEARCH sessions USING INDEX idx_sessions_user_updated (user_id=?)` |
| Q3（归属校验） | `SEARCH sessions USING INDEX sqlite_autoindex_sessions_1 (id=?)` |
| Q4（消息游标翻页） | `SEARCH messages USING INDEX sqlite_autoindex_messages_1 (session_id=? AND seq>?)` |
