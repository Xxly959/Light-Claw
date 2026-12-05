# LightClaw 源码学习路线

[返回仓库首页](../../../README.md) · [中文使用指南](../README.zh-CN.md) · [架构设计](architecture.zh-CN.md) · [目标与验收](goals.zh-CN.md) · [核心能力验证说明](core-capabilities-verified.zh-CN.md)

从一条普通私聊消息开始顺藤摸瓜，不需要第一天读完整个 monorepo。推荐阅读入口：[仓库 README](../../../README.md) -> [项目范围](project-scope.zh-CN.md) -> [架构说明](architecture.zh-CN.md) -> [部署说明](deployment.zh-CN.md)。学习与实验请使用独立的临时目录，不要覆盖正在使用的 `.env` 和控制目录。

## 先建立三层边界

- `packages/lightclaw` + `eval`：本项目的核心研发范围，涵盖飞书 Card 2.0 / Slack 接入、运行时编排与 5 个解耦模块、长周期 `GoalStore` 与确定性验收、双预算分层记忆闭环（`memory_search` / `memory_lint` / `withMemoryAbstentionGuard`）与 3,480 项评测、权限策略与 128-bit 审批票据、Docker 沙箱与 `48 KiB` 分块原子写入、主备模型路由与缓存感知 FinOps。
- `packages/agent` 与 `packages/ai`：上游 `pi-mono` 提供的单轮 Agent ReAct 循环、统一模型流式接口与事件结构。
- `packages/coding-agent`：上游 `pi-mono` 提供的 `SessionManager`（`context.jsonl`）、上下文压缩（Compaction）与技能加载基础设施。

学习的核心目标是解释**状态与数据每一步如何变换、哪些不变量由确定性代码保障**，而不是死记所有类名。

---

## 第一遍：追踪一条消息与 5 个解耦模块

```mermaid
flowchart LR
    A["main.ts 启动与锁校验"] --> B["feishu.ts / slack.ts 标准化消息"]
    B --> C["queued-events.ts 持久接纳与频道队列"]
    C --> D["runtime.ts 编排 + chat-context.ts + prompt-workflow.ts"]
    D --> E["agent.ts + memory-loader.ts + prompt-builder.ts + run-presenter.ts"]
    E --> F["ModelRouter + withMemoryAbstentionGuard + 工具循环"]
    F --> G["feishu-cards.ts 800ms 节流 Card 2.0 回复与双层审计"]
    G --> B
```

按顺序打开阅读：

1. `src/main.ts`：读 `parseArgs`、配置加载、`validateSandbox` 沙箱契约检查、`acquireControlLock` 单实例锁、`createLightClawRuntime` 与信号退出。理解为何 `main.ts` 直接入口只读进程环境，而 `scripts/start-lightclaw.sh` 会加载 `.env`。
2. `src/transport.ts`：先看 `ChatEvent`、`ChatActor`、`ChatTransport`、`ChatHandler`、`ChatContext`。弄清为何 `user` 与 `origin` 由宿主内存传递，不能靠模型文本伪造。
3. `src/feishu.ts` 与 `src/feishu-cards.ts`：读 `FeishuBot.start`、消息接收、Card JSON 2.0 纯函数构建（`buildRunCardV2`）及 `card.action.trigger` 回调（`run_stop`、`approval_decide`、`goal_control`），对照 `src/slack.ts` 看平台差异止于何处。
4. `src/queued-events.ts` 与 `src/channel-queue.ts`：看持久接纳、同频道 FIFO 串行、跨频道并发、排队超时与容量上限（`maxPending = 5`，不含正在运行的 1 项），理解为何 `stop` 必须绕过排队直接生效。
5. `src/runtime.ts`、`src/chat-context.ts` 与 `src/prompt-workflow.ts`：从 `handleEvent` 读起，区分管理命令、`/prompt` 表单、普通任务与内部目标续跑；在 `chat-context.ts` 中看 `800 ms` 节流合并的 `patchRunCard` 与串行 Promise 链如何消除飞书纯文本 20 次编辑上限。
6. `src/agent.ts` 及解耦模块 `src/memory-loader.ts`、`src/prompt-builder.ts`、`src/run-presenter.ts`：依次读 `createAgentRunner`、系统提示词组装、记忆索引读取、流事件订阅与运行收尾。

---

## 第二遍：工具执行、权限票据与 Docker 容器沙箱

1. 打开 `src/tools/index.ts`，依次阅读 `read.ts`、`bash.ts`、`write.ts`、`edit.ts`、`attach.ts` 与 `src/tools/atomic-write.ts`。
   - 理解为何 `write` / `edit` 通过 `writeExecutorFileAtomic` 按 UTF-8 码点边界切分 `48 KiB` 分块写入临时文件再 `mv -f` 原子替换（既规避 Linux `128 KiB` `E2BIG` 报错，又不占用 `docker-supervisor.py` 的心跳 `stdin`）。
2. 阅读 `src/policy/capabilities.ts`、`danger.ts`、`decide.ts`、`approvals.ts` 与 `src/authorization.ts`。
   - 追踪固定裁决链：能力表校验 -> 危险规则与信任定级 -> `signatureFor(channelId, toolName, argsDigest)` 128-bit 一次性审批票据生成与消费。
3. 阅读 `src/sandbox.ts`、`src/docker-supervisor.py` 与 `src/attachment-reader.py`。
   - 看懂容器非 root、`--network none`、`--cap-drop ALL` 校验、`<channelDir>/scratch/.tool-logs/` 截断归档路径映射、subreaper 进程树清理，以及宿主从 `/` 逐级 `dir_fd` + `O_NOFOLLOW` 附件读取。

---

## 第三遍：上下文、双预算分层记忆闭环与 `/prompt` 门禁

对比四类存储的边界：

| 存储位置 | 职责说明 |
| :--- | :--- |
| `<channelDir>/log.jsonl` | 原始聊天历史流水，不直接等同于单次模型请求上下文 |
| `<channelDir>/context.jsonl` | 当前会话结构化消息，超长时由 `SessionManager` 执行 Compaction 压缩 |
| `MEMORY.md` 与 `memory/*.md` | 跨会话分层长期记忆（`4 KiB / 1,800 字符` 常驻索引 + 按需读取主题笔记） |
| 工作区外 `<controlDir>/` | `GoalStore`、`DurableInbox`、`ApprovalStore` 与 `.audit/` 确定性状态，模型不可写 |

1. **分层记忆闭环**：阅读 `src/memory-loader.ts`（超 `4 KiB` 时扫描前 `64 KiB` 优先提升 `[rule]` / `[priority: high]` / `[supersedes: ...]`）、`src/memory/search.ts`（实质内容行优先于标题/目录链接 + 同层按文件轮转）、`src/memory/layout-lint.ts`（双预算、越界/悬空链接、孤立笔记与 `supersedes` 链静态检查）以及 `src/memory/abstention-guard.ts`（`withMemoryAbstentionGuard`：未读检索线索下拦截提前拒答草稿、通过 `structuredClone(draft.usage)` 无损保留计费并合成最多 3 个 `read` 调用）。可结合 [`eval/report.md`](../../../eval/report.md) 对照 3,480 项正式评测结论。
2. **执行前 `/prompt` 门禁**：阅读 `src/prompt-rewrite.ts`、`src/prompt-input.ts` 与 `src/prompt-workflow.ts`，理解 `offered -> running -> preview -> running -> consumed` 状态机、`validateProtectedLiterals` 字面量硬校验、独立无工具 `REVIEW_SYSTEM` 复核以及与主会话 `context.jsonl` 的上下文隔离。

---

## 第四遍：长期目标、确定性验收与 FinOps 成本治理

1. 阅读 `src/goals/types.ts`、`control.ts`、`store.ts`、`commands.ts` 与 `verifier.ts`（及 `acceptance.ts` / `artifact.ts`）。
   - 画出 `active / paused / awaiting_confirmation / completed / cancelled` 状态迁移图；理解 `passed / failed / inconclusive` 三态验收、Docker 命令执行前后 `assertGoalSnapshots` 二次快照校验，以及自然语言目标的 `attemptId` 创建者确认绑定。
2. 阅读 `src/model-router.ts` 与 `src/pricing.ts`。
   - 理解为何 `ModelRouter` 只在首字节输出前切换备用模型；看懂 `parseModelPricingJson`、`computeEffectiveBudgetTokens`（`LIGHTCLAW_CACHE_READ_TOKEN_WEIGHT`）以及单次运行 `maxRunCost` 与跨周期 `GoalState.usage`（`maxGoalCost`）双层熔断。

---

## 第五遍：崩溃恢复、不确定结果隔离与状态备份

1. 阅读 `src/durable-inbox.ts`、`durable-state.ts`、`operations.ts`、`recovery-control.ts` 与 `health.ts`。
   - 比较 `queued`、`running`、`completed` 与 `unknown`：理解为何进程崩溃或超时中断的 `running` 任务在重启后必须转入 `unknown` 并暂停自动重放，等待 `/recover` 人工核对。
2. 阅读 `scripts/state-backup.py` 与 `test/backup-restore.test.ts`，理解停机锁校验、工作区与控制目录双根备份、SHA-256 清单核验与不覆盖恢复原则。

---

## 第六遍：用离线工程回归验证理解

遵循 `AGENTS.md`：静态检查在仓库根目录执行 `npm run check`；运行定向测试时从 `packages/lightclaw` 目录执行（macOS 下设置 `TMPDIR=/private/tmp`），不要运行 `npm test`、`npm run build` 或 `npm run dev`：

```bash
cd packages/lightclaw
TMPDIR=/private/tmp npx tsx ../../node_modules/vitest/dist/cli.js --run \
  test/memory-closed-loop.test.ts \
  test/session-memory.test.ts \
  test/feishu-cards.test.ts \
  test/output-tools.test.ts \
  test/pricing-governance.test.ts \
  test/policy-core.test.ts \
  test/channel-isolation.test.ts \
  test/goals.test.ts \
  test/goal-verification.test.ts \
  test/inbox-lifecycle.test.ts \
  test/recovery-control.test.ts \
  test/prompt-redesign.test.ts \
  test/agent-runner.test.ts
```

## 学完后的自检清单

合上代码，确认自己能结合具体文件与函数名回答：
1. 概率模型与确定性运行时（Harness）各自负责什么？上游 `pi-mono` 与 `packages/lightclaw` 的边界在哪里？
2. `log.jsonl`、`context.jsonl`、`MEMORY.md` 与工作区外 `control/` 为什么要分开存储？
3. 为什么朴素按需读取（S1）省了 92% 记忆前缀 Token 却比全量注入（S0）更贵？S2 和 `withMemoryAbstentionGuard` 分别解决了什么问题？
4. 谁决定长期目标真正完成？为什么验收结果要分 `passed / failed / inconclusive` 三态？
5. 一次性审批票据如何防止参数掉包？`writeExecutorFileAtomic` 为什么要按 `48 KiB` 分块而不是走 `stdin`？
6. 任务执行中途崩溃重启后，为什么进入 `unknown` 而不是立即自动重跑一遍？
