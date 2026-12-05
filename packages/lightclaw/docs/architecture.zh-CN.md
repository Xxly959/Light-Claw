# LightClaw 架构说明

[返回仓库首页](../../../README.md) · [中文使用指南](../README.zh-CN.md) · [目标与验收](goals.zh-CN.md) · [源码学习路线](learning-path.zh-CN.md) · [长期记忆评测报告](../../../eval/report.md)

LightClaw 的核心设计原则是：**概率模型负责推理决策与工具参数提议，确定性代码负责状态推进、能力边界、崩溃幂等恢复与基于真实产物的交付验收**。

---

## 一、主调用链与模块拓扑

```mermaid
flowchart LR
    User["飞书 (Card JSON 2.0) / Slack 用户"] --> Transport["ChatTransport (feishu.ts / slack.ts / feishu-cards.ts)"]
    Transport --> Inbox["DurableInbox + ChannelQueue (queued-events.ts)"]
    Inbox --> Runtime["runtime.ts 编排 + chat-context.ts + prompt-workflow.ts"]

    subgraph AgentRuntime["Agent 运行时与模型流管线"]
        Runtime --> Runner["agent.ts + memory-loader.ts + prompt-builder.ts + run-presenter.ts"]
        Runner --> Loop["pi-agent-core Agent Loop"]
        Loop <--> Guard["withMemoryAbstentionGuard + ModelRouter + pricing.ts"]
        Guard <--> Provider["pi-ai 多模型流式接口"]
        Loop <--> Policy["policy/decide.ts + capabilities.ts + danger.ts + approvals.ts"]
        Runner <--> Session["SessionManager (context.jsonl 压缩与恢复)"]
    end

    Policy --> Tools["tools/ (read / write / edit / bash / attach / memory_search / memory_lint / goal_*)"]
    Tools --> Sandbox["sandbox.ts + docker-supervisor.py + atomic-write.ts (48KiB 分块)"]
    Session --> Workspace["工作区 lightclaw-data/ (MEMORY.md / memory/ / scratch/.tool-logs/)"]
    Runner <--> Goal["工作区外 control/ (GoalStore Schema 2 + verifier.ts + instance.lock)"]
    Runner --> Audit["工作区外 .audit/ (runs.jsonl / tool-calls.jsonl / spans.jsonl)"]
    Runtime --> Transport
```

### 核心单一职责模块分工

为避免单文件职责膨胀，`packages/lightclaw/src/` 将运行时编排与单次 Agent 执行拆分为职责明确的模块组合：

| 模块路径 | 核心职责 |
| :--- | :--- |
| `src/transport.ts`、`src/feishu.ts`、`src/slack.ts`、`src/feishu-cards.ts` | 平台无关 `ChatTransport` 契约、飞书 WebSocket 与 Card JSON 2.0 纯函数构建器、Slack Socket Mode 适配、身份绑定卡片动作回调 |
| `src/durable-inbox.ts`、`src/queued-events.ts`、`src/channel-queue.ts` | 入站消息与定时任务持久接纳（`queued -> running -> completed \| unknown`）、同频道 FIFO 串行与跨频道并发队列、`stop` 优先通道 |
| `src/runtime.ts`、`src/chat-context.ts`、`src/prompt-workflow.ts` | 事件分流（管理命令、`/prompt` 表单、普通对话、长期目标内部续跑）、`800 ms` 节流合并的流式卡片补丁与串行 Promise 链、执行前提示词预览与确认闭环 |
| `src/agent.ts`、`src/memory-loader.ts`、`src/prompt-builder.ts`、`src/run-presenter.ts` | 会话初始化、双预算记忆索引读取与高优规则提升、系统提示词组装、工具步骤格式化与上下文 Token 统计 |
| `src/memory/search.ts`、`src/memory/layout-lint.ts`、`src/memory/abstention-guard.ts` | 内容行优先 + 按文件轮转的 `memory_search`、10 类结构与 `supersedes` 链静态检查 `memory_lint`、未读线索下保留草稿计费（`structuredClone`）的强制回查护栏 |
| `src/policy/`、`src/sandbox.ts`、`src/docker-supervisor.py`、`src/tools/atomic-write.ts` | 声明式能力表、危险规则与参数摘要绑定的 128-bit 一次性审批票据、非 root `--network none` Docker 容器挂载校验、Python subreaper 心跳进程树监督、`48 KiB` UTF-8 分块临时文件 + `mv -f` 原子写入 |
| `src/model-router.ts`、`src/pricing.ts`、`src/audit/`、`src/telemetry/spans.ts` | 首字节前切换的主备模型路由、自定义单价/错峰倍率与缓存读折算权重、单次与跨周期 `Goal` 双层金额熔断、脱敏双层审计与 OTLP/JSON 追踪 Span |
| `src/goals/store.ts`、`src/goals/verifier.ts`、`src/goals/control.ts` | 工作区外 Schema 2 目标状态机、基线 SHA-256 文件与 Docker 命令三态验收（`passed / failed / inconclusive`）、`sourcePaths` 前后快照复验与 `attemptId` 创建者确认 |

---

## 二、内外双层循环（Inner ReAct Loop vs. Outer Goal Loop）

1. **内层循环（Single-Run ReAct Loop）**：由 `pi-agent-core` 驱动单次 `session.prompt` 内的“模型推理 -> `beforeToolCall` 策略裁决 -> 工具执行 -> `toolResult` 回传 -> 下一轮模型推理”，直到模型返回 `stopReason = "stop"` 或触发单轮时长、工具次数、折算 Token、金额熔断及取消信号。
2. **外层循环（Cross-Run Verifiable Goal Loop）**：位于单次运行之外，由 `runtime.ts` 与工作区外的 `GoalStore` 协同驱动。当长期目标处于 `active` 且未达轮次/失败/停滞/累计金额上限时，运行时自动投递一条 `origin: "continuation"` 内部续跑事件推进下一周期；当模型调用 `goal_complete` 时，必须通过 `verifier.ts` 的确定性文件/Docker 命令检查或创建者对当前 `attemptId` 的确认，方可进入 `completed`。

把 `GoalStore`、`ApprovalStore` 和 `DurableInbox` 存放在可写工作区之外（`control/` 目录）是核心安全不变量：即使旧对话被 `SessionManager` 压缩，或者模型在容器内执行任意文件写入，都无法丢失或伪造目标验收状态。

---

## 三、四类数据存储与分层记忆闭环

- `<channelDir>/log.jsonl`：完整原始聊天流水日志，供持久追溯与跨重启增量同步。
- `<channelDir>/context.jsonl`：实际发送给模型的结构化会话上下文，支持超长自动摘要压缩（Compaction）。
- `MEMORY.md`、`.shared/memory/*.md` 与 `<channelDir>/memory/*.md`：跨会话分层长期记忆。每次运行以 `O_NOFOLLOW` 读取全局与频道 `MEMORY.md`（受 `4 KiB / 1,800 字符` 双预算约束，超限时扫描前 `64 KiB` 将 `[rule]`、`[priority: high]` 与 `[supersedes: ...]` 提前打包）；详细事实存放在按需读取的专题笔记中，由 `memory_search`、`memory_lint` 与 `withMemoryAbstentionGuard` 构成“检索排序 -> 静态校验 -> 防提前拒答”闭环。
- 工作区外 `<controlDir>/`：保存 `instance.lock`、`goal.json`（Schema 2）、`approvals.json`、`DurableInbox` 记录与 `.audit/` 账本。

---

## 四、纵深安全边界与执行前 `/prompt` 门禁

1. **前置意图对齐与防越权扩写（`/prompt`）**：飞书表单 -> `prompt-input.ts` / `prompt-rewrite.ts` 独立无工具生成候选 -> `validateProtectedLiterals` 校验代码/路径/URL/变量/数字字面量保留 -> 独立无工具 `REVIEW_SYSTEM` 复核原意与授权边界 -> `feishu-cards.ts` 可编辑预览 -> 原发送者确认后仅最终文本进入 `AgentRunner`。`changes / assumptions / openQuestions` 属于控制与 UI 数据，绝不混入主会话 `context.jsonl`。
2. **运行期权限、票据与沙箱**：`decideToolCall` 固定按“未登记或缺失能力直接 `deny` -> 命中高危规则/低信任/强制审批策略 -> 查询并消费匹配 `sha256(channelId + "\0" + toolName + "\0" + argsDigest)` 的一次性票据 -> 返回 `allow` 或 `approve`”顺序裁决。Docker 容器强制校验非 root、`--network none`、`--cap-drop ALL`、`no-new-privileges`、资源上限及挂载契约；宿主附件读写全程使用 `dir_fd` + `O_NOFOLLOW` + `fstat` 指纹比对。
