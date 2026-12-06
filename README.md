# LightClaw

**面向受控工具执行、分层记忆闭环与多实例 HTTP/SSE 服务化的自托管 Agent 系统（飞书 / Slack / HTTP API）**

[English](packages/lightclaw/README.md) · [中文使用指南](packages/lightclaw/README.zh-CN.md) · [架构设计](packages/lightclaw/docs/architecture.zh-CN.md) · [后端工程基建](packages/lightclaw/docs/backend-architecture.zh-CN.md) · [k6 压测报告](packages/lightclaw/docs/benchmark-loadtest.zh-CN.md) · [5 个踩坑精讲](packages/lightclaw/docs/troubleshooting-deep-dive.zh-CN.md) · [长期记忆评测报告](eval/report.md) · [源码学习路线](packages/lightclaw/docs/learning-path.zh-CN.md)

> 在飞书 / Slack / HTTP API 中交付任务与长期目标：Agent 在非 root、无网络 Docker 沙箱里调用文件与 Shell 工具，宣称完成前必须通过确定性代码验收或创建者确认；同时提供 MySQL 8 / Redis 分布式锁 / 异步 `202` 长任务与 SSE `Last-Event-ID` 断线续传的后端基础设施。

- **可验证完成**：`goal_complete` 后由确定性代码校验产物哈希 / 验收命令，模型无法改写自身目标状态。
- **分层记忆实测**：自建 116 题合成集、单模型（DeepSeek Flash）正式评测 3,480 项，准确率与全量注入持平（90.69% vs 90.86%），单项成本中位数降低 43.6%。
- **安全执行**：工具能力表 + 参数绑定的一次性审批票据 + 无网络、无特权的频道级容器。
- **HTTP/SSE 多实例服务化**：MySQL 8 / SQLite WAL 双驱动仓储、Redis Lua 分布式锁 + `fencing_token` 库内校验、`Idempotency-Key` 跨格式重放、异步 Runs + SSE `Last-Event-ID` 续传；同机 `nginx + 2× app` `grafana/k6` 实测 200 路并发 SSE 长连接 0% 失败、全局共享限流精确收敛 `329` 次。

<!-- 待补充脱敏后的飞书实机截图（/goal 运行卡与确认完成按钮）时，可放置于 packages/lightclaw/docs/images/feishu-goal.png 并替换或补充下方过渡图 -->
![HTTP/SSE 异步任务与 Last-Event-ID 断线续传实录（本地 mock/faux 实测）](packages/lightclaw/docs/images/http-sse-resume-demo.svg)

*图示：本地 HTTP/SSE 服务在 `mock/faux` 模式下实测捕获：`POST /sessions` → `POST /runs`（`202 Accepted` + `Idempotency-Key` 重放）→ 客户端第 3 帧主动断开 → 携带 `Last-Event-ID: 3` 无损续传 `4..6` 至 `done` → Bob 越权查询返回 `404 SESSION_NOT_FOUND`。*

![分层记忆正式评测成本-准确率帕累托前沿（M1 deepseek-flash，合成集）](eval/figures/81898cfb588e-cost-accuracy-pareto.png)

*图示：自建合成集单模型（DeepSeek Flash，3,480 项）正式评测中各臂通过率与单项参考成本中位数对比（S2 与 S0 位于帕累托前沿，详见 [eval/report.md](eval/report.md)）。*

---

## 快速开始

运行要求：**Node.js >= 22.19.0**、npm、Linux 或 macOS 宿主环境、宿主 **Python 3.9+**（用于内核文件锁与 `O_NOFOLLOW` 附件安全读写，容器内 Python 不可替代宿主依赖；运行 `eval/` 离线复现需 **Python 3.12+**），以及飞书或 Slack 应用凭证。启用容器沙箱时需安装并运行 Docker。

### 1. 安装依赖与创建沙箱容器

```bash
git clone https://github.com/Xxly959/Light-Claw.git
cd Light-Claw
npm install
mkdir -p lightclaw-data
bash packages/lightclaw/docker.sh create ./lightclaw-data
```

> 说明：直接通过 `npx tsx` 从源码运行无需预执行 `npm run build`。若需运行 `eval/harness/reproduce.py`，请保留完整 Git 历史（不要使用 `--depth 1` 浅克隆），以便离线诊断脚本读取基线提交。

### 2. 配置 `.env` 并启动（推荐）

复制无凭证配置模板，按本地环境填入飞书/Slack 与模型凭证后，通过启动器拉起服务：

```bash
cp packages/lightclaw/config.env.example .env
# 编辑 .env：填入 LIGHTCLAW_FEISHU_APP_ID / LIGHTCLAW_FEISHU_APP_SECRET、模型 provider/ID 与 API Key
# 如需启用 Docker 沙箱，可设 LIGHTCLAW_SANDBOX=docker:lightclaw-sandbox 或传参启动：
bash scripts/start-lightclaw.sh --sandbox=docker:lightclaw-sandbox
```

> 说明：`scripts/start-lightclaw.sh` 会自动加载仓库根目录的 `.env`；若直接调用 `npx tsx packages/lightclaw/src/main.ts`，则只读取当前进程环境变量或 pi 认证存储（`~/.pi/lightclaw/auth.json`），不会自动读取 `.env`。

### 3. 直接命令行启动与健康探测

```bash
export LIGHTCLAW_MODEL_PROVIDER=deepseek
export LIGHTCLAW_MODEL_ID=deepseek-v4-flash
export DEEPSEEK_API_KEY='your-api-key'
# 自定义 OpenAI 兼容网关可按需覆盖：
# export OPENAI_BASE_URL='https://your-gateway.example/v1'
# export LIGHTCLAW_MODELS_FILE='/absolute/path/to/models.json'

export LIGHTCLAW_TRANSPORT=feishu
export LIGHTCLAW_FEISHU_APP_ID='cli_xxx'
export LIGHTCLAW_FEISHU_APP_SECRET='your-app-secret'

npx tsx packages/lightclaw/src/main.ts \
  --sandbox=docker:lightclaw-sandbox \
  ./lightclaw-data
```

- **飞书应用权限要求**：开启机器人能力，使用长连接订阅 `im.message.receive_v1`（接收消息）与 `card.action.trigger`（卡片交互按钮与 `/prompt` 表单回调），开通消息读取、发送与 `im.v1.message.patch` 卡片更新权限，客户端需支持飞书 Card JSON 2.0。私聊直接发送，群聊 `@机器人`。若需机器人在群聊被 `@` 时自动结合之前未 `@` 它的群友讨论记录作答，还需在飞书开放平台开通**获取群组中所有消息**权限（`im:message.group_msg`）；未开通时会自动降级为仅记录 `@机器人` 的群消息。
- **macOS 路径校验提示**：macOS 下 `/tmp` 为指向 `/private/tmp` 的符号链接，若在临时目录放置工作区/控制目录或运行本地测试，需显式设置 `TMPDIR=/private/tmp` 以满足控制目录无符号链接校验。
- **无凭证运维探测与离线复现**：
  ```bash
  # 查看 CLI 帮助（无需平台或模型凭证）
  npx tsx packages/lightclaw/src/main.ts --help

  # 检查单实例锁、进程存活、运行时就绪与平台连接状态
  npx tsx packages/lightclaw/src/main.ts --health=./lightclaw-data --control=./lightclaw-control

  # 输出机器可读的沙箱挂载与隔离边界报告
  npx tsx packages/lightclaw/src/main.ts --isolation-report ./lightclaw-data --sandbox=docker:lightclaw-sandbox

  # 离线复现记忆评测链路（校验 232 条判分规则、S0/S1 缺陷复现、单元测试、布局检查与 faux 冒烟）
  python3 eval/harness/reproduce.py
  ```

<details>
<summary>切换为 Slack Socket Mode</summary>

开启 Slack 应用的 Socket Mode，按 [Slack 接入指南](packages/lightclaw/docs/slack-bot-minimal-guide.md) 配置事件订阅与 Bot Token Scopes，随后设置：

```bash
export LIGHTCLAW_TRANSPORT=slack
export LIGHTCLAW_SLACK_APP_TOKEN='xapp-xxx'
export LIGHTCLAW_SLACK_BOT_TOKEN='xoxb-xxx'
npx tsx packages/lightclaw/src/main.ts --sandbox=docker:lightclaw-sandbox ./lightclaw-data
```

</details>

---

## 核心功能与日常使用

### 1. 长期目标与确定性验收（`/goal`）

在聊天中直接下达多轮长期目标，或使用 JSON 声明创建时固定的自动验收契约：

```text
/goal 读取 scratch/notes.md，整理成 scratch/report.md，并附上结果文件
/goal create {"objective":"根据 notes.md 生成报告","acceptance":{"files":[{"path":"scratch/report.md","contains":["结论"],"changed":true}]}}
/goal status
/goal pause
/goal resume
/goal cancel
```

- **推进与验收机制**：Agent 每轮调用 `goal_progress` 记录进展，自认完成时调用 `goal_complete`。自动验收模式核对文件相对创建基线的 SHA-256 变化、必含文本及 Docker 容器内验收命令；自然语言目标进入 `awaiting_confirmation`，由创建者点击飞书卡片上的**“确认完成”**按钮或发送 `/goal confirm <goalId> <attemptId>` 确认。
- **卡片内交互闭环**：飞书运行卡与目标卡内联提供**停止运行**、**确认完成 / 暂停 / 恢复 / 取消目标**按钮，所有回调均校验平台真实操作者身份（创建者/可信用户/管理员）并经 `DurableInbox` 幂等去重。详见 [目标状态与验收说明](packages/lightclaw/docs/goals.zh-CN.md)。

### 2. 飞书执行前受控提示词门禁（`/prompt` 与 `任务入口`）

普通聊天消息直接进入 Agent 执行。对于复杂或高成本任务，可在飞书发送 `任务入口`（或 `/prompt-entry`）生成可置顶的复用入口卡片，或发送 `/prompt [初始草稿]` 打开表单：

1. 输入任务草稿（最多 1,000 个 UTF-16 单元）：点击**“原文发送”**直接执行；点击**“优化并预览”**则在**独立、无工具、与主会话隔离**的临时请求中生成结构化候选（输出 `taskType`、`prompt`、`changes`、`assumptions`、`openQuestions`）。
2. **双门禁校验**：代码先执行 `validateProtectedLiterals` 强制逐字保留原文代码块、反引号、文件路径、URL、`{{变量}}` 与全部数字约束，再发起独立无工具 `REVIEW_SYSTEM` 约束复核，严防将用户的“分析/查看/建议”擅自扩写升级为“修改/部署/执行授权”。复核不通过直接拒绝发布候选且不启动任务。
3. **预览编辑与确认隔离**：卡片单独展示改动说明、保守假设与待确认问题（作为纯文本 UI 辅助信息，绝不混入主 Agent 上下文），用户可在编辑框内修改候选提示词（分段编辑上限 12,000 单元）并点击**“确认发送”**。确认前零工具副作用，只有最终确认文本作为单条用户消息进入主会话 `context.jsonl`。

### 3. 工作区数据布局与分层记忆工具

对话、记忆、附件和产物按频道存放在 `lightclaw-data/` 下；控制状态（`GoalStore`、`DurableInbox`、`ApprovalStore`、审计账本与 `instance.lock`）存放在工作区外的控制目录：

```text
lightclaw-data/
├── MEMORY.md                        # 全局常驻记忆索引（<= 4 KiB / 1,800 字符）
├── .shared/memory/                  # 跨频道只读共享主题笔记（*.md）
├── settings.json                    # Agent 运行设置
├── events/                          # 定时/一次性唤醒任务 JSON
└── <channelId>/
    ├── MEMORY.md                    # 频道常驻记忆索引（超限优先保留 [rule] / [supersedes]）
    ├── memory/                      # 频道按需读取主题笔记（*.md）
    ├── log.jsonl                    # 完整聊天流水历史
    ├── context.jsonl                # 发送给模型的结构化会话上下文（支持 Compaction）
    ├── attachments/                 # 入站附件安全落盘目录
    ├── scratch/                     # 临时文件与 .tool-logs/ 超长工具输出归档
    └── skills/                      # 频道级扩展技能
```

- **内置记忆工具**：Agent 可调用 `memory_search`（在当前频道与 `.shared/memory/` 范围内检索，实质内容行优先于标题/目录链接并按文件轮转）与 `memory_lint`（确定性检查双预算、越界/悬空链接、孤立笔记、重复条目、冲突标记与 `[id: ...]` / `[supersedes: ...]` 更正链完整性）。
- **运行时拒答护栏**：默认开启 `LIGHTCLAW_MEMORY_ABSTENTION_GUARD=true`，当 `memory_search` 命中了未打开的候选笔记而模型试图直接回答“未记录/不清楚”时，运行时自动拦截一次并合成受控 `read` 工具调用回查笔记。

---

## 架构与任务执行流

LightClaw 是一个基于 TypeScript 构建的自托管 Agent 运行时与多实例 HTTP/SSE 后端服务：支持飞书 / Slack 长连接接入与 `LIGHTCLAW_TRANSPORT=http` 多实例水平扩展（Nginx + Redis + MySQL 8），遵循**“概率模型负责推理决策与工具提议，确定性代码负责状态推进、安全边界、崩溃幂等恢复与结果验收”**的设计原则，通过受控沙箱调用文件与 Shell 工具，在模型宣称完成前强制核验真实产物或等待创建者确认。

```mermaid
flowchart LR
    Chat["飞书 (Card JSON 2.0) / Slack"] --> Inbox["DurableInbox 与频道 FIFO 队列"]
    Inbox --> Runtime["runtime.ts 编排与 /prompt 预览门禁"]
    Runtime --> Runner["agent.ts 与 5 个解耦模块"]
    Runner --> Stream["ModelRouter + withMemoryAbstentionGuard"]
    Stream --> Policy["decide.ts 能力裁决与 128-bit 审批票据"]
    Policy --> Sandbox["Docker 沙箱 + 48KiB 分块原子写"]
    Sandbox --> Runner
    Runner --> Verifier["GoalStore (工作区外) + verifier.ts 验收"]
    Verifier -->|未完成且未超限: 内部续跑| Inbox
    Verifier -->|passed 或创建者确认 attemptId| Chat
```

---

## 核心架构支柱

| 核心模块 | 解决的工程问题 | 确定性实现机制 |
| :--- | :--- | :--- |
| **可验证长周期目标（GoalStore）** | 传统 Agent 口头声称完成即结束、多轮中断丢失进展、模型可篡改自身状态 | 将 Schema 2 目标状态（`<control>/<channel>/goal.json`）隔离存储于可写工作区之外；模型提交 `goal_complete` 后须通过基线 SHA-256 文件校验、共享预算与取消信号约束下的 Docker 验收命令（执行前后二次校验 `sourcePaths` 快照）或创建者绑定 `attemptId` 人工确认，按 `passed / failed / inconclusive` 三态裁决 |
| **双预算分层记忆与运行期闭环** | 全量注入记忆导致长程对话成本膨胀，朴素截断丢失尾部更正与隐式规则，目录标题挤占检索窗口且模型未读笔记提前拒答 | 常驻 `MEMORY.md` 受 `4 KiB / 1,800 字符` 双预算约束，超限时扫描前 `64 KiB` 优先保留 `[rule]`、`[priority: high]` 与 `[supersedes: ...]` 条目；长文本下沉至按需读取的主题笔记，以显式 `supersedes` 链维护同实体属性单一活跃真值；内置内容行优先轮转检索 `memory_search`、10 类静态布局校验 `memory_lint` 及无损保留被拦截草稿计费（`structuredClone`）的强制回查护栏 `withMemoryAbstentionGuard` |
| **纵深工具权限与容器沙箱** | 提示词注入诱发越权删除/外发、符号链接逃逸读取宿主机敏感路径、`>128 KiB` 大文件写入报 `E2BIG` 或中断半写损坏 | 声明式工具能力表（`fs:read` / `fs:write` / `exec` / `upload` / `goal:control`）与高危规则裁决；对需确认操作签发参数摘要绑定（`sha256(channelId + "\0" + toolName + "\0" + argsDigest)`）的 128-bit 一次性审批票据，篡改参数重新拦截；支持频道级非 root、`--network none`、`--cap-drop ALL` Docker 容器、Python subreaper 心跳监督（`docker-supervisor.py`）、宿主 `O_NOFOLLOW` 附件安全读写、`<channelDir>/scratch/.tool-logs/` 截断日志归档及 `48 KiB` UTF-8 码点分块 + `mv -f` 原子写入 |
| **崩溃幂等恢复与单实例锁** | 平台重推事件或进程崩溃重启导致有副作用任务被盲目重复执行 | 宿主内核 `fcntl.flock`（`instance.lock`）单实例保护；消息与定时事件先持久落盘 `DurableInbox`（`queued -> running -> completed \| unknown`）；异常中断或结果不确定的执行转入 `unknown` 隔离态并暂停自动重放，由创建者或管理员通过 `/recover` 核对处置 |
| **主备模型路由与缓存感知 FinOps** | 供应商限流/5xx 中断任务、高缓存命中多轮任务误触发 Token 计数熔断、零费率自定义网关缺失用量观测 | `ModelRouter` 仅在首字节可动作输出前透明切换备用模型并维护冷却窗口；支持按模型覆盖自定义单价与错峰倍率（`LIGHTCLAW_MODEL_PRICING_JSON`），引入缓存读折算权重（`LIGHTCLAW_CACHE_READ_TOKEN_WEIGHT`），打通单次运行（`LIGHTCLAW_RUN_MAX_COST`）与跨周期目标累计（`GoalState.usage` / `LIGHTCLAW_GOAL_MAX_COST`）双层金额熔断，落地脱敏双层工具审计与 OTLP/JSON 追踪 Span |
| **飞书 Card 2.0 与执行前 `/prompt` 门禁** | 飞书单条纯文本 20 次编辑上限、Slack 格式泄漏、模糊任务在消耗高昂多轮预算前缺少受控消歧 | 抽象 `ChatTransport` 适配飞书长连接与 Slack Socket Mode；飞书端基于 `800 ms` 节流合并的 `im.v1.message.patch` 输出 Card JSON 2.0（含语义色表头、Markdown 回复、`collapsible_panel` 工具轨迹及带身份鉴权与幂等去重的停止、审批、目标确认/暂停/恢复/取消按钮）；提供主会话隔离的 `/prompt` 执行前预览门禁，经路径/代码/数字字面量硬校验（`validateProtectedLiterals`）与独立无工具约束复核（`REVIEW_SYSTEM`）拦截越权扩写 |

LightClaw 以 [pi-mono](https://github.com/badlogic/pi-mono) 的 `packages/mom`（约 4.5k 行的 Slack bot）为起点改名演进，复用其模型协议、ReAct 循环与会话压缩（`packages/ai`、`packages/agent`、`packages/coding-agent`）。在此基础上于 [`packages/lightclaw`](packages/lightclaw) 与 [`eval/`](eval/report.md) 新增的部分包括：飞书 Card 2.0 与群聊被动上下文接入、GoalStore 与验收器、DurableInbox 崩溃恢复、权限与审批、分层记忆与护栏、成本治理、HTTP/SSE API 与异步 Runs 断线续传、MySQL 8 / SQLite WAL 双仓储、Redis 分布式锁与限流、`Idempotency-Key` 幂等控制、单/多实例 `grafana/k6` 压测套件，以及独立可复现的长期记忆评测套件（当前 `packages/lightclaw/src` 约 `2.96 万行` 源码、`83` 个测试文件，`eval/harness` 约 `5 千行` 代码、`8` 个测试文件）。

---

## 分层记忆正式评测与归因闭环（`eval/`）

`packages/lightclaw` 产品包本身保持纯净个人 Agent 运行时（不内置评测 CLI 入口）；仓库根目录的 [`eval/`](eval/report.md) 提供了冻结版本 `s2-frozen`（`89ab43601`）在官方 `M1`（`deepseek-flash`）上的完整正式评测（`116 题 × 6 臂 × 5 次 = 3,480 项`，每臂 `580 项`，以 `10,000` 次按题聚类配对 bootstrap 计算 95% 置信区间，对 24 个子类别比较做 Holm 校正）。完整协议、原始追踪与复现命令见 [`eval/protocol.json`](eval/protocol.json)、[`eval/report.md`](eval/report.md) 与 [`eval/REPRODUCE.md`](eval/REPRODUCE.md)。

> 注：以下数据来自自建合成集与单模型（DeepSeek Flash），外部效度、写入质量与未重跑冻结测试集的边界详见 [`eval/report.md`](eval/report.md) 的局限性说明。

### 1. 正式 6 臂总体对比（`3,480 / 3,480` 项）

| 评测臂 | 设计定义 | 通过数（准确率） | 峰值参考成本中位数（元/项） | 延迟 p50 / p95（秒） | 模型轮次中位数 | 记忆段估算 Token 中位数 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| **N** | 无记忆下限（不注入记忆、不开放读取） | 108 / 580（18.62%） | 0.003737 | 3.96 / 6.93 | 3 | 11 |
| **S0** | 全量注入基准（全量拼接记忆，无截断） | 527 / 580（90.86%） | 0.001468 | 1.38 / 4.82 | 1 | 6,519.5 |
| **S1** | 朴素索引基线（4 KiB 顺序截断 + 按需 `read`） | 474 / 580（81.72%） | 0.001798 | 2.12 / 5.90 | 2 | 527.5 |
| **S2** | **双预算分层记忆（规则优先 + `supersedes` 单一真值 + 紧凑主题笔记）** | **526 / 580（90.69%）** | **0.000827** | **1.52 / 5.47** | **1** | **485.5** |
| **T** | 截断隔离对照（S0 仅叠加 4 KiB 截断） | 479 / 580（82.59%） | 0.001723 | 2.03 / 5.12 | 2 | 643.5 |
| **O** | Oracle 理想相关片段注入上限 | 530 / 580（91.38%） | 0.000558 | 1.15 / 4.56 | 1 | 21 |

### 2. 四个记忆体量梯度对比（`12 / 32 / 64 / 128 KiB`）

| 正式体量 | S0 / S1 / S2 通过率 | S1 / S0 成本中位数比 | S2 / S0 成本中位数比 | S2 对 S0 准确率差及配对 95% CI |
| :--- | :--- | ---: | ---: | ---: |
| **12 KiB** | 91.0% / 82.8% / 89.7% | 219.8% | 92.4% | −1.38 [−8.97, +7.59] 个百分点 |
| **32 KiB** | 91.0% / 89.0% / 88.3% | 158.1% | 47.1% | −2.76 [−8.28, +2.07] 个百分点 |
| **64 KiB** | 94.5% / 83.4% / 93.1% | 133.3% | 60.3% | −1.38 [−6.90, +2.76] 个百分点 |
| **128 KiB** | **86.9% / 71.7% / 91.7%** | **74.2%** | **59.8%** | **+4.83 [−2.07, +13.10] 个百分点** |

### 3. 核心结论、成本机理与工程闭环边界

- **相对朴素索引 S1 的提升**：S2 整体准确率较 S1 提升 **+8.97 个百分点**（95% CI `[+3.28, +15.00]`）；其中**事实更正题**由 `50 / 80` 提升至 `80 / 80`（S1 命中旧值 `29 / 80`，S2 为 `0 / 80`），**隐式规则题**由 `54 / 100` 提升至 `93 / 100`。
- **相对全量注入 S0 的成本与体量表现**：S2 与 S0 总体通过数仅差 1 次（`526` vs `527`，差值 `−0.17` 个百分点，95% CI `[−3.45, +3.28]`），记忆段估算 Token 中位数由 `6,519.5` 降至 `485.5`，**峰值参考成本中位数降低 43.6%**；在最大的 `128 KiB` 体量下，S2 以 S0 **59.8%** 的中位成本取得 **91.7%** 准确率（S0 为 `86.9%`），单独通过该体量的准确率非劣（`> −3` 个百分点）与成本门槛。
- **前缀缓存与多轮读取的成本悖论（D5）**：正式评测中 `S0 / S1 / S2` 的输入缓存读占比分别为 `98.4% / 90.0% / 90.8%`。S1 虽然将记忆段估算长度压缩了约 92%，但因模型轮次中位数从 `1` 增至 `2`（多一轮对话前缀重算），成本中位数反而比全量注入 S0 高 `22.4%`；S2 通过常驻高频规则与更正将中位轮次维持在 `1` 轮，从而真正兑现成本下降。
- **错误归因与生产化闭环（`src/memory/`）**：正式评测未通过全部复合 C6 门禁（64 KiB 非劣下界为 `−6.90` 个百分点，且需要回查笔记的子集由 S1 的 `80 / 80` 退化至 `69 / 80`，11 次失分均未打开目标笔记）。归因定位表明：旧检索按文件顺序先到先得，目录链接与 `#` 标题挤占了 6 条返回窗口，且模型在仍有未打开线索时提前输出“未记录”。据此在 [`packages/lightclaw/src/memory/`](packages/lightclaw/src/memory) 生产化落地：
  1. `memory_search`（[`src/memory/search.ts`](packages/lightclaw/src/memory/search.ts)）：实质内容行优先于 `#` 标题/Markdown 链接行，并在同层级内按文件轮转（Round-Robin）分配窗口；
  2. `memory_lint`（[`src/memory/layout-lint.ts`](packages/lightclaw/src/memory/layout-lint.ts)）：静态校验 `4 KiB / 1,800 字符` 双预算、跨频道越界链接（`escapesChannelScope`）、悬空链接、孤立笔记与 `supersedes` 分叉/循环；
  3. `withMemoryAbstentionGuard`（[`src/memory/abstention-guard.ts`](packages/lightclaw/src/memory/abstention-guard.ts)）：当存在未打开的 `memory_search` 候选笔记且模型草稿直接声称“未记录”时，在单次运行与剩余工具预算内自动拦截一次、丢弃草稿防止卡片闪现错误拒答、合成最多 3 个 `read` 调用，并通过 `structuredClone(draft.usage)` 无损保留被拦截草稿的 Token 与成本计费（已通过 [`test/memory-closed-loop.test.ts`](packages/lightclaw/test/memory-closed-loop.test.ts) 与 [`test/session-memory.test.ts`](packages/lightclaw/test/session-memory.test.ts) 离线契约回归验证，未重跑冻结正式测试集）。

---

## 权限、预算与成本治理配置

所有控制项均可通过环境变量或 `.env` 配置，缺省值保持开箱即用兼容性：

### 1. 运行、目标与 FinOps 成本治理

| 环境变量 | 默认值 | 作用说明 |
| :--- | ---: | :--- |
| `LIGHTCLAW_RUN_MAX_DURATION_MS` | `300000` | 单次运行模型与工具阶段总时限（毫秒） |
| `LIGHTCLAW_RUN_MAX_TOOL_CALLS` | `100` | 单次运行允许的工具调用上限 |
| `LIGHTCLAW_RUN_MAX_TOKENS` | `100000` | 单次运行折算 Token 预算上限（结合 `LIGHTCLAW_CACHE_READ_TOKEN_WEIGHT`） |
| `LIGHTCLAW_CACHE_READ_TOKEN_WEIGHT` | `1` | 缓存命中读取（`cacheRead`）计入运行 Token 预算的折算权重（如设 `0.1` 防高缓存命中任务误触发熔断） |
| `LIGHTCLAW_RUN_MAX_COST` | 无 | 单次运行金额熔断上限（达到后停止后续调用） |
| `LIGHTCLAW_GOAL_MAX_COST` | 无 | 单个长期目标跨周期累计金额熔断上限（持久化于 `GoalState.usage`，超限自动暂停目标） |
| `LIGHTCLAW_MODEL_PRICING_JSON` | 无 | 按 `provider/model`、`modelId` 或 `*` 覆盖每百万 `input`/`output`/`cacheRead`/`cacheWrite` 单价及错峰折扣 `multiplier` |
| `LIGHTCLAW_MODEL_FALLBACKS` | 无 | 主备模型容灾列表（形如 `provider/model,provider/model`，仅在首字节输出前切换） |
| `LIGHTCLAW_GOAL_MAX_CYCLES` | `8` | 单个长期目标最大自动推进轮次 |
| `LIGHTCLAW_GOAL_MAX_FAILURES` | `2` | 连续失败轮次达到阈值时自动暂停目标 |
| `LIGHTCLAW_GOAL_MAX_STALE_CYCLES` | `2` | 连续无进展轮次达到阈值时自动暂停目标 |
| `LIGHTCLAW_FEISHU_CARD_PATCH_MS` | `800` | 飞书 Card JSON 2.0 流式补丁节流合并窗口（毫秒） |
| `LIGHTCLAW_MEMORY_ABSTENTION_GUARD` | `true` | 是否启用未读检索线索下的运行时强制回查护栏 |

### 2. 安全策略、容器隔离与审计追踪

| 环境变量 | 默认值 | 作用说明 |
| :--- | :--- | :--- |
| `LIGHTCLAW_TRUSTED_USER_IDS` | 空（全部可信） | 可信平台用户 ID 列表；名单外用户触发执行或外发需人工审批 |
| `LIGHTCLAW_CONTROL_ADMIN_USER_IDS` | 空 | 控制面管理员用户 ID 列表（可管理审批、恢复与跨用户取消） |
| `LIGHTCLAW_CHANNEL_POLICY_JSON` | 全量能力 | 声明策略档位，如 `{"readonly":{"caps":["fs:read"],"approval":"off"}}` |
| `LIGHTCLAW_CHANNEL_POLICY_MAP_JSON` | 无 | 频道 ID 到策略档位映射，如 `{"oc_xxx":"readonly"}` |
| `LIGHTCLAW_POLICY_MODE` | `enforce` | `enforce`（强制拦截/审批）或 `off`（仅写审计摘要，应急回滚用） |
| `LIGHTCLAW_APPROVAL_TTL_MS` | `1800000` | 128-bit 一次性审批票据有效期（毫秒，默认 30 分钟） |
| `LIGHTCLAW_CHANNEL_CONTAINERS_JSON` | 无（共享容器） | 频道专属 Docker 容器映射，如 `{"oc_xxx":"lightclaw-chan-oc_xxx"}` |
| `LIGHTCLAW_SANDBOX_FALLBACK` | `shared` | 未配置专属容器时的回退策略：`shared`（共用容器）或 `deny`（拒绝执行） |
| `LIGHTCLAW_AUDIT_PAYLOAD_MODE` | `digest` | 工具审计载荷级别：`off` / `digest`（参数 SHA-256 摘要）/ `full`（`0600` 原文落盘） |
| `LIGHTCLAW_OTLP_ENDPOINT` | 无 | OTLP/JSON 追踪 Span 导出地址（本地始终写入 `<control>/.audit/spans.jsonl`） |

需要限制工具跨频道访问文件系统时，可为指定频道创建专属容器（仅挂载 `lightclaw-data/<频道ID> -> /workspace/<频道ID>` 及可选只读 `/workspace/.shared`）：

```bash
bash packages/lightclaw/docker.sh create-channel ./lightclaw-data <频道ID>
export LIGHTCLAW_CHANNEL_CONTAINERS_JSON='{"<频道ID>":"lightclaw-chan-<频道ID>"}'
```

查询工作区外 `<控制目录>/.audit/tool-calls.jsonl` 中的工具调用审计记录：

```bash
npx tsx packages/lightclaw/src/audit/cli.ts ./lightclaw-data --last=20
npx tsx packages/lightclaw/src/audit/cli.ts ./lightclaw-data --blocked
npx tsx packages/lightclaw/src/audit/cli.ts ./lightclaw-data --tool=bash --json
```

---

## 仓库结构与文档索引

| 路径 | 职责说明 |
| :--- | :--- |
| [`packages/lightclaw`](packages/lightclaw) | LightClaw 核心运行时：飞书 Card 2.0 / Slack 接入、长周期 `GoalStore` 与验收器、双预算分层记忆与护栏、权限与审批票据、Docker 沙箱与分块原子写、主备路由、FinOps 定价治理与双层审计 |
| [`eval`](eval/report.md) | 长期记忆正式评测套件（`s2-frozen`）：116 题 × 6 臂 × 5 次（3,480 项）评测协议、Runner 适配器、离线分析脚本、图表与复现指南 |
| [`packages/ai`](packages/ai) | 上游多模型统一流式接口与事件协议（`@mariozechner/pi-ai`） |
| [`packages/agent`](packages/agent) | 上游单轮 ReAct 工具循环核心（`@mariozechner/pi-agent-core`） |
| [`packages/coding-agent`](packages/coding-agent) | 上游会话持久化、上下文压缩与技能加载基础设施（`@mariozechner/pi-coding-agent`） |
| [`packages/tui`](packages/tui) | `coding-agent` 依赖的终端渲染组件（`@mariozechner/pi-tui`） |

### 专题文档

- **入门与架构**：[中文使用指南](packages/lightclaw/README.zh-CN.md) · [English Guide](packages/lightclaw/README.md) · [架构说明](packages/lightclaw/docs/architecture.zh-CN.md) · [源码学习路线](packages/lightclaw/docs/learning-path.zh-CN.md) · [后端工程基建](packages/lightclaw/docs/backend-architecture.zh-CN.md) · [MySQL 8 数据库设计与 EXPLAIN](packages/lightclaw/docs/database-schema.zh-CN.md) · [单/多实例 k6 压测报告](packages/lightclaw/docs/benchmark-loadtest.zh-CN.md)
- **功能与安全边界**：[长期目标与验收](packages/lightclaw/docs/goals.zh-CN.md) · [沙箱配置](packages/lightclaw/docs/sandbox.zh-CN.md) · [企业化安全加固](packages/lightclaw/docs/enterprise-hardening.zh-CN.md) · [核心能力验证边界](packages/lightclaw/docs/core-capabilities-verified.zh-CN.md) · [MCP 客户端集成](packages/lightclaw/docs/mcp.zh-CN.md)
- **运维与评测**：[部署与备份恢复](packages/lightclaw/docs/deployment.zh-CN.md) · [崩溃恢复语义](packages/lightclaw/docs/recovery.zh-CN.md) · [资源策略](packages/lightclaw/docs/resources.zh-CN.md) · [故障排查](packages/lightclaw/docs/troubleshooting.zh-CN.md) · [5 个真实踩坑与架构排查精讲](packages/lightclaw/docs/troubleshooting-deep-dive.zh-CN.md) · [长期记忆正式评测报告](eval/report.md)

---

## HTTP 后端服务化与 Docker Compose 快速启动（MySQL 8 + SSE）

除飞书 / Slack 长连接接入外，LightClaw 支持 `LIGHTCLAW_TRANSPORT=http` 单端口后端服务模式，提供 REST 会话 CRUD、SSE 流式对话、`Idempotency-Key` 幂等与跨格式重放（409/422）、API Key 多用户隔离、Redis 分布式会话锁（Lua + `fencing_token`）与全局共享令牌桶限流（`429 + Retry-After`）、TypeBox 参数校验、离线 `/openapi.json` + `/docs` 交互文档、Prometheus HTTP/SSE/连接池 `/metrics` 指标，以及 **MySQL 8 (`mysql2` 连接池) / SQLite WAL** 双驱动持久化。

### 1. 一键启动（单实例 / 多实例 Nginx + Redis 拓扑）

> 安全说明：`docker-compose.yml` 与 `docker-compose.multi.yml` 中的 `mysql` 与 `redis` 均仅绑定宿主机回环地址（`127.0.0.1:13306` / `127.0.0.1:16379`），应用容器通过最小权限专用账号 `lightclaw_app`（仅授予 `lightclaw` 库权限，禁止使用 `root`）连接数据库。`.env.example` 与 Compose 中的默认密码及 `lc_demo_*` Key/Token **仅限本地开发体验使用，公网或生产部署前必须在 `.env` 中全部覆盖为强随机密钥**。

```bash
cp .env.example .env
# 生产/公网部署请务必修改 MYSQL_ROOT_PASSWORD、LIGHTCLAW_MYSQL_PASSWORD、
# LIGHTCLAW_HTTP_API_KEYS 与 LIGHTCLAW_OPS_AUTH_TOKEN。
# 默认开启 LIGHTCLAW_LLM_MODE=mock（复用 @mariozechner/pi-ai faux provider，无需真实模型 Key 即可体验完整流式与持久化链路）；
# 若需接入真实模型，在 .env 中设 LIGHTCLAW_LLM_MODE=live 并填写 OPENAI_API_KEY / DEEPSEEK_API_KEY。

# 单实例（app + mysql + redis）
docker compose up -d --build
docker compose ps

# 多实例水平扩展（nginx:alpine + app-1 + app-2 + mysql:8.4 + redis:7-alpine）
docker compose -f docker-compose.multi.yml up -d --build
docker compose -f docker-compose.multi.yml ps
```

### 2. 完整 `curl` 对话流程验证

以下示例对应 `.env.example` 默认演示配置（`alice` Key 为 `lc_demo_alice_key`，`bob` Key 为 `lc_demo_bob_key`，运维 Bearer Token 为 `lc_demo_ops_token`）：

```bash
# 1) 健康检查与 MySQL 8 连接池就绪检查
curl -i http://127.0.0.1:8080/healthz
curl -i http://127.0.0.1:8080/readyz

# 2) OpenAPI 3.1.0 描述与零外部 CDN 离线交互文档
curl -s http://127.0.0.1:8080/openapi.json | head -n 12
curl -i http://127.0.0.1:8080/docs | head -n 10

# 3) 未携带 API Key 访问返回 401 统一错误信封
curl -i http://127.0.0.1:8080/api/v1/sessions

# 4) Alice 创建隔离会话（返回 session_id）
SESSION_ID=$(curl -s -X POST http://127.0.0.1:8080/api/v1/sessions \
  -H "Authorization: Bearer lc_demo_alice_key" \
  -H "Content-Type: application/json" \
  -d '{"title":"Demo Session"}' \
  | node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(j.data.id)")

# 5) 发送消息并通过 SSE 流式输出（event: start / delta / done）
curl -N -X POST "http://127.0.0.1:8080/api/v1/sessions/${SESSION_ID}/messages" \
  -H "Authorization: Bearer lc_demo_alice_key" \
  -H "Content-Type: application/json" \
  -d '{"content":"remember secret CODE-8080","stream":true}'

# 6) Keyset 游标分页查询历史（无 OFFSET）；Bob 越权访问返回 404 SESSION_NOT_FOUND
curl -s "http://127.0.0.1:8080/api/v1/sessions/${SESSION_ID}/messages?limit=50" \
  -H "Authorization: Bearer lc_demo_alice_key"
curl -i "http://127.0.0.1:8080/api/v1/sessions/${SESSION_ID}/messages" \
  -H "Authorization: Bearer lc_demo_bob_key"

# 7) 重启应用验证 MySQL 8 历史与通道 context.jsonl 双存储连续性
docker compose restart app
curl -s "http://127.0.0.1:8080/api/v1/sessions/${SESSION_ID}/messages" \
  -H "Authorization: Bearer lc_demo_alice_key"

# 8) 异步长任务（202 Accepted）与 SSE Last-Event-ID 断线续传
RUN_ID=$(curl -s -X POST "http://127.0.0.1:8080/api/v1/sessions/${SESSION_ID}/runs" \
  -H "Authorization: Bearer lc_demo_alice_key" \
  -H "Content-Type: application/json" \
  -d '{"content":"long async run with resume"}' \
  | node -e "const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(j.data.run_id)")
curl -s "http://127.0.0.1:8080/api/v1/runs/${RUN_ID}" -H "Authorization: Bearer lc_demo_alice_key"
curl -N -H "Authorization: Bearer lc_demo_alice_key" -H "Last-Event-ID: 0" \
  "http://127.0.0.1:8080/api/v1/runs/${RUN_ID}/events"

# 9) Prometheus 指标与级联删除会话（同时删除 DB 记录与通道工作目录）
curl -s http://127.0.0.1:8080/metrics -H "Authorization: Bearer lc_demo_ops_token"
curl -s -X DELETE "http://127.0.0.1:8080/api/v1/sessions/${SESSION_ID}" \
  -H "Authorization: Bearer lc_demo_alice_key"
```

### 3. 单/多实例 `grafana/k6` 实测压测摘要（`mock/faux` 模式）

在 Docker Desktop（`10 CPUs`、`8.32 GB` 内存，Compose 同网 `grafana/k6 v2.4.0` + `mysql:8.4.13` + `redis:7-alpine` + `nginx:alpine`）下每组预热后运行 3 轮（各 15s）取中位数（完整原始数据与边界见 [单/多实例 k6 压测报告](packages/lightclaw/docs/benchmark-loadtest.zh-CN.md)）：

| 实验组 | 对比变量 | 中位 RPS | P50 / P95 / P99 (ms) | 核心观测 |
| :--- | :--- | ---: | :--- | :--- |
| 单实例连接池（40 VUs 读写） | `pool = 2 / 10 / 20` | 738.36 / **800.48** / 691.16 | `pool=10`: 51.59 / 98.32 / 112.92 | `pool=10` 吞吐最优且全组 0% 5xx |
| 单实例令牌桶限流（20 VUs） | `rateLimit = false / true` | 8,008.79 / **31,671.96** | `on`: 0.44 / 0.98 / 1.43 | `2xx` 收敛为 329 次，DB 排队从 407,604 降至 43 |
| 单实例长连接 SSE（TTFT=200ms） | `50 / 100 / 150 VUs` | 27.73 / 54.83 / **80.33** | `150 VUs`: 2,062 / 2,159 / 2,293 | 独立基线 150 路 SSE 活跃连接 0% 失败 |
| 多实例扩展（Nginx, 40 VUs） | `1×` vs `2× app` | 721.79 / **834.42** | `2×`: 11.26 / 150.40 / 179.34 | 请求 50/50 均分，连接池排队从 14,558 降至 5,483 |
| 双实例共享 Redis 限流（20 VUs） | `off` vs `Redis Lua on` | 12,992.10 / **25,095.51** | `on`: 0.59 / 1.19 / 1.70 | 双实例合计 `2xx` 精确收敛 `329`，DB 排队 `0` |
| 双实例长连接 SSE（Nginx 反代） | `150` / `200 VUs` | 82.93 / **109.68** | `200 VUs`: 1,935 / 2,177 / 2,275 | `200` 路同步长连接流完整透传，0% 失败 |

---

## 开发与验证

在仓库根目录执行静态与类型全检（Biome 代码规范、`tsgo --noEmit`、浏览器冒烟与前端类型检查）：

```bash
npm run check
```

从 `packages/lightclaw` 目录运行定向离线契约与回归测试（使用离线 `faux` 模型、Mock 平台 SDK 与受控临时目录，不发起外部网络请求；macOS 环境需显式指定 `TMPDIR=/private/tmp` 以满足控制目录无符号链接校验）：

```bash
cd packages/lightclaw
TMPDIR=/private/tmp npx tsx ../../node_modules/vitest/dist/cli.js --run \
  test/feishu-cards.test.ts \
  test/output-tools.test.ts \
  test/pricing-governance.test.ts \
  test/memory-closed-loop.test.ts \
  test/session-memory.test.ts \
  test/goals.test.ts \
  test/goal-commands.test.ts \
  test/policy-core.test.ts \
  test/channel-isolation.test.ts \
  test/agent-runner.test.ts
```

---

## 许可证与致谢

[MIT](LICENSE)。LightClaw 基于 [pi-mono](https://github.com/badlogic/pi-mono) 构建，保留上游版权声明与提交历史。感谢 pi 提供模型接口、Agent 循环与会话管理基础设施。
