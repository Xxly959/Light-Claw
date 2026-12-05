# LightClaw 使用指南

[English](README.md) · [仓库首页](../../README.md) · [架构设计](docs/architecture.zh-CN.md) · [目标验收](docs/goals.zh-CN.md) · [记忆评测报告](../../eval/report.md) · [学习路线](docs/learning-path.zh-CN.md)

LightClaw 将飞书长连接（Card JSON 2.0）与 Slack Socket Mode 接入同一套自托管 Agent 运行时，支持长周期可验证目标（`GoalStore`）、双预算分层记忆闭环（`memory_search` / `memory_lint` / `withMemoryAbstentionGuard`）、声明式工具权限与 128-bit 一次性审批票据、Docker 容器沙箱与 48 KiB 分块原子写入、主备模型容灾、缓存感知 FinOps 成本治理以及跨重启幂等恢复（`DurableInbox`）。

> 范围说明：`packages/lightclaw` 产品包本身保持纯净个人 Agent 运行时（不导出独立评测 CLI，见 `test/product-scope.test.ts`）；仓库级长期记忆 3,480 项正式评测与复现套件位于 [`../../eval/`](../../eval/report.md)。

---

## 推荐的源码启动方式

已有 `.env` 无需覆盖。首次配置可在仓库根目录复制无凭证模板：

```bash
cp packages/lightclaw/config.env.example .env
# 本地编辑 .env，填写飞书/Slack 凭证与模型配置
bash scripts/start-lightclaw.sh --sandbox=docker:lightclaw-sandbox
```

- `scripts/start-lightclaw.sh` 会自动加载仓库根目录的 `.env`；若直接调用 `packages/lightclaw/src/main.ts` 入口，则仅读取当前进程环境变量与 pi 认证存储（`~/.pi/lightclaw/auth.json`）。
- 模板默认 `LIGHTCLAW_SANDBOX=host`（以当前宿主机 OS 用户权限执行工具）；如需 Docker 隔离，请先通过 `bash packages/lightclaw/docker.sh create ./lightclaw-data` 创建容器，再将 `LIGHTCLAW_SANDBOX` 设为 `docker:lightclaw-sandbox`。自定义网关模型可通过 `LIGHTCLAW_MODELS_FILE` 注册，完整步骤见 [部署与备份恢复](docs/deployment.zh-CN.md)。

---

## 安装与平台接入

在仓库根目录安装依赖：

- 环境要求：**Node.js >= 22.19.0**、npm、Linux 或 macOS 宿主机，以及宿主 **Python 3.9+**（附件 `O_NOFOLLOW` 安全读写与 `instance.lock` 内核文件锁依赖宿主 POSIX/Python，Docker 容器内 Python 不能代替宿主依赖）。Node Agent 运行在宿主机，Docker 容器仅承载工具执行环境。

```bash
git clone https://github.com/Xxly959/Light-Claw.git
cd Light-Claw
npm install
mkdir -p lightclaw-data
bash packages/lightclaw/docker.sh create ./lightclaw-data
```

配置模型凭证（示例 ID 存在于内置模型目录中，需配置有效 API Key 或通过 `LIGHTCLAW_MODELS_FILE` 注册自定义网关模型）：

```bash
export LIGHTCLAW_MODEL_PROVIDER=deepseek
export LIGHTCLAW_MODEL_ID=deepseek-v4-flash
export DEEPSEEK_API_KEY='你的密钥'
# 使用自定义 OpenAI 兼容网关时按需设置：
# export OPENAI_BASE_URL='https://your-gateway.example/v1'
# export OPENAI_API_KEY='你的网关密钥'
```

### 1. 飞书模式（Card JSON 2.0 交互闭环）

```bash
export LIGHTCLAW_TRANSPORT=feishu
export LIGHTCLAW_FEISHU_APP_ID='cli_xxx'
export LIGHTCLAW_FEISHU_APP_SECRET='xxx'
npx tsx packages/lightclaw/src/main.ts --sandbox=docker:lightclaw-sandbox ./lightclaw-data
```

- 飞书应用需启用机器人能力，通过长连接订阅 `im.message.receive_v1`（接收消息）与 `card.action.trigger`（卡片按钮与表单回调），并授予读取、发送及更新消息（`im.v1.message.patch`）权限，客户端须支持飞书 Card JSON 2.0。
- 运行中回复统一以 **Card JSON 2.0** 渲染，按 `LIGHTCLAW_FEISHU_CARD_PATCH_MS`（默认 `800` ms）节流窗口合并更新并在结束时确定性补刷终态卡片，规避飞书单条纯文本 20 次编辑上限。
- 单张卡片内集成：运行态语义色表头、Markdown 主正文、`collapsible_panel` 可折叠工具调用轨迹与错误详情、底部耗时/Token/缓存命中率/成本摘要栏，以及带身份鉴权与 `DurableInbox` 幂等去重的**停止运行**、**批准/拒绝高危操作**和**确认/暂停/恢复/取消长期目标**按钮。

### 2. Slack 模式（Socket Mode）

开启 Socket Mode，并按 [Slack 接入指南](docs/slack-bot-minimal-guide.md) 配置事件与权限：

```bash
export LIGHTCLAW_TRANSPORT=slack
export LIGHTCLAW_SLACK_APP_TOKEN='xapp-xxx'
export LIGHTCLAW_SLACK_BOT_TOKEN='xoxb-xxx'
npx tsx packages/lightclaw/src/main.ts --sandbox=docker:lightclaw-sandbox ./lightclaw-data
```

Docker 工具容器默认使用 `--network none`；当工具确需联网时，可在创建容器前显式设置 `LIGHTCLAW_SANDBOX_NETWORK=bridge`。容器断网不影响宿主 Agent 的飞书/Slack 连接与模型请求。详见 [沙箱配置](docs/sandbox.zh-CN.md)。

---

## 长期目标、确定性验收与预算治理

```text
/goal 把解析器的单元测试覆盖率提高到 90%，并给出测试结果
/goal status
/goal pause
/goal resume
/goal cancel
```

- **外置状态与验收契约**：创建目标后，Agent 每轮调用 `goal_progress` 保存进展，完成时调用 `goal_complete` 申请验收。目标状态（Schema 2 `GoalStore`）保存在工作区外的 `<控制目录>/<channelId>/goal.json`（可通过 `LIGHTCLAW_CONTROL_DIR` 指定；历史工作区内旧状态须停机运行 `lightclaw-goal-migrate` 显式迁移）。
- **人工确认与自动规则验收**：自然语言目标等待创建者点击卡片上的**“确认完成”**按钮或发送 `/goal confirm <goalId> <attemptId>` 确认；JSON 目标在创建时固定文件/Docker 命令规则，核对文件相对基线的 SHA-256 变化、必含文本，并在 Docker 容器中执行验收命令（执行前后二次核验 `sourcePaths` 的 SHA-256/inode/device 快照），按 `passed / failed / inconclusive` 三态裁决。详见 [长期目标与完成验收](docs/goals.zh-CN.md)。

### 预算、队列与 FinOps 环境变量

| 环境变量 | 默认值 | 含义说明 |
| :--- | ---: | :--- |
| `LIGHTCLAW_GOAL_MAX_CYCLES` | `8` | 单个长期目标最大推进轮次 |
| `LIGHTCLAW_GOAL_MAX_FAILURES` | `2` | 连续失败达到该轮数时自动暂停目标 |
| `LIGHTCLAW_GOAL_MAX_STALE_CYCLES` | `2` | 连续无进展达到该轮数时自动暂停目标 |
| `LIGHTCLAW_GOAL_MAX_COST` | 无 | 长期目标跨周期累计金额上限（持久化于 `GoalState.usage`，超限自动暂停） |
| `LIGHTCLAW_RUN_MAX_DURATION_MS` | `300000` | 单次运行模型/工具阶段总时限（毫秒） |
| `LIGHTCLAW_RUN_MAX_TOOL_CALLS` | `100` | 单次运行允许的工具调用次数上限 |
| `LIGHTCLAW_RUN_MAX_TOKENS` | `100000` | 单次运行已报告折算 Token 上限 |
| `LIGHTCLAW_CACHE_READ_TOKEN_WEIGHT` | `1` | 缓存读（`cacheRead`）计入 `LIGHTCLAW_RUN_MAX_TOKENS` 的折算权重（如设 `0.1`） |
| `LIGHTCLAW_RUN_MAX_COST` | 无 | 单次运行金额熔断上限 |
| `LIGHTCLAW_MODEL_PRICING_JSON` | 无 | 自定义模型单价（每百万 `input`/`output`/`cacheRead`/`cacheWrite`）与错峰倍率 `multiplier` |
| `LIGHTCLAW_BASH_TIMEOUT_SECONDS` | `120` | `bash` 工具未显式传 `timeout` 时的默认秒数 |
| `LIGHTCLAW_PLATFORM_TIMEOUT_MS` | `30000` | 平台 API 请求等待超时（毫秒） |
| `LIGHTCLAW_FEISHU_CARD_PATCH_MS` | `800` | 飞书运行卡片 `im.v1.message.patch` 节流合并间隔（毫秒） |
| `LIGHTCLAW_QUEUE_MAX_PENDING` | `5` | 单频道待执行队列容量（不含正在运行的 1 项） |
| `LIGHTCLAW_QUEUE_MAX_WAIT_MS` | `300000` | 排队等待期限（毫秒），过期不执行 |
| `LIGHTCLAW_CHANNEL_CACHE_MAX_ENTRIES` | `128` | 状态与平台队列缓存的最大频道条目数 |
| `LIGHTCLAW_CHANNEL_CACHE_IDLE_TTL_MS` | `900000` | 空闲频道资源保留期限（毫秒） |

> 边界说明：Token 与成本阈值在每次收到模型用量报告（`message_end`）后结算生效，单次模型响应可略微越过阈值，不能替代供应商账户侧账单硬限额；零费率网关只要返回 Token 计数，运行日志与卡片页脚仍会展示 Token 用量与缓存命中率。

---

## 数据布局与双预算分层记忆闭环

```text
lightclaw-data/
├── MEMORY.md                        # 全局记忆索引（<= 4 KiB / 1,800 字符）
├── .shared/memory/                  # 跨频道只读共享专题笔记（*.md）
├── settings.json                    # Agent 设置
├── events/                          # 定时唤醒任务
└── <频道 ID>/
    ├── MEMORY.md                    # 频道记忆索引（超限优先保留 [rule] / [supersedes]）
    ├── memory/                      # 频道专题笔记（*.md）
    ├── log.jsonl                    # 完整聊天历史
    ├── context.jsonl                # 发送给模型的会话上下文
    ├── attachments/                 # 入站附件
    ├── scratch/                     # 临时文件与 .tool-logs/ 超长工具输出归档
    └── skills/                      # 频道技能
```

1. **双预算常驻索引与高优条目提升（`src/memory-loader.ts`）**：每次运行以 `O_NOFOLLOW` 重读全局与频道 `MEMORY.md`，每份最多注入 `4 KiB`（`4,096` 字节）完整 UTF-8 行；当索引超过 `4 KiB` 且后方（最多扫描 `64 KiB`）存在 `- [rule]`、`[priority: high]` 或 `[supersedes: ...]` 条目时，自动将高优规则与更正提到普通条目之前再按 `4 KiB` 预算打包注入。
2. **分层轮转检索 `memory_search`（`src/memory/search.ts`）**：在当前频道与 `.shared/memory/` 范围内执行大小写不敏感检索（无精确子串命中时自动回退为多词全包含匹配），将实质内容行排在 `#` 标题与 Markdown 链接目录行之前，并在同层级内按文件轮转分配返回槽位（默认 6 条，上限 12 条）。
3. **静态布局校验 `memory_lint`（`src/memory/layout-lint.ts`）**：确定性检查 `MEMORY.md` 双预算（`4 KiB` 与 `1,800` 字符）、跨频道越界链接（`escapesChannelScope`）、悬空链接、未被索引链接的孤立笔记、重复条目、Git 冲突标记，以及 `[id: ...]` / `[supersedes: ...]` 更正链中的残留旧事实、分叉与循环。
4. **运行时无损拒答护栏 `withMemoryAbstentionGuard`（`src/memory/abstention-guard.ts`）**：默认开启（`LIGHTCLAW_MEMORY_ABSTENTION_GUARD=true`）。当模型调用过 `memory_search` 留下未打开的候选笔记，却试图直接输出“未记录/不清楚”等拒答草稿时，在剩余工具预算允许且本轮尚未触发过的前提下，自动拦截并丢弃该草稿（不推向聊天卡片），复制 `structuredClone(draft.usage)` 保留草稿 Token 与成本计费，合成最多 3 个 `read` 工具调用强制回查候选笔记，并写入 `memory_guard_triggered` 审计事件。

---

## 沙箱写入、附件权限与崩溃恢复

- **分块原子写入与工具日志归档**：`write` 与 `edit` 工具通过 `src/tools/atomic-write.ts`（`writeExecutorFileAtomic`）按 UTF-8 码点边界切分为 `48 KiB` 分块写入同目录临时文件，全部成功后执行 `mv -f` 原子替换（避开 `docker-supervisor.py` 独占的心跳 `stdin` 通道），避免 `>128 KiB` 大文件触发内核 `ARG_MAX`（`E2BIG`）报错及中断半写损坏；超长工具截断日志写入 `<channelDir>/scratch/.tool-logs/`（逐级 `lstatSync` 拒绝符号链接），在 Docker 容器内映射为 `/workspace/<channelId>/scratch/.tool-logs/...`。
- **附件 `O_NOFOLLOW` 权限边界**：宿主附件读取（`src/attachment-reader.py`）从 `/` 逐级以 `O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC` 打开目录描述符，校验单硬链接普通文件（`<= 20 MiB`）并在读取前后比对 `fstat` 指纹（`st_dev, st_ino, st_size, st_mtime_ns, st_ctime_ns, st_nlink`），拒绝目录穿越、跨频道文件与符号链接。
- **崩溃恢复与不确定态隔离**：运行时通过内核锁保持单实例；消息与事件先落盘 `DurableInbox`，异常中断保留为 `unknown` 并暂停该频道自动重放，等待创建者或管理员通过 `/recover` 核对处置。详见 [恢复说明](docs/recovery.zh-CN.md)。

---

## 飞书执行前受控提示词门禁（`/prompt`）

普通文本直接交给 Agent 执行。在飞书发送 `任务入口`（或 `/prompt-entry`）可打开并置顶复用入口卡，或发送 `/prompt [初始文本]` 打开表单：

1. 输入原文（最多 1,000 个 UTF-16 单元）：点击**“原文发送”**直接执行；点击**“优化并预览”**则在独立、无工具、与主会话隔离的请求中生成结构化候选（`taskType`、`prompt`、`changes`、`assumptions`、`openQuestions`），先经 `validateProtectedLiterals` 校验代码块、反引号、路径、URL、变量与数字字面量保留，再由独立无工具 `REVIEW_SYSTEM` 复核原意与授权边界（拦截把“查看/分析”擅自升级为“修改/执行”）。
2. 原卡片更新为预览态，单独以纯文本展示改动说明、假设与待确认项（不随任务发送给主 Agent），编辑框支持最多 12,000 单元分段编辑。
3. 原发送者在 30 分钟有效期内点击**“确认发送”**后，仅最终提交文本作为一条用户消息进入主 Agent 会话 `context.jsonl`；未确认、复核失败、超时或中断均不执行任务，也不自动回退执行原文。可通过 `LIGHTCLAW_FEATURE_OPTIMIZATION=false` 关闭该入口。

---

## 开发与离线回归验证

静态检查在仓库根目录执行 `npm run check`（不包含测试）。在 `packages/lightclaw` 目录运行已授权的定向离线回归（macOS 下显式传入 `TMPDIR=/private/tmp`）：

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

权威审计位于工作区外的 `<控制目录>/.audit/`（包含 `runs.jsonl`、`tool-calls.jsonl`、`spans.jsonl` 与显式启用的 `payloads/`）。路径、配额、保留期与备份恢复命令见 [部署说明](docs/deployment.zh-CN.md) 与 [开发规则](../../AGENTS.md)。
