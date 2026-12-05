# LightClaw

**A self-hosted agent runtime for Feishu and Slack featuring controlled tool execution, dual-budget layered memory, and verifiable goal completion.**

[中文](README.zh-CN.md) · [Repository Overview](../../README.md) · [Architecture](docs/architecture.zh-CN.md) · [Goal Acceptance](docs/goals.zh-CN.md) · [Memory Evaluation](../../eval/report.md) · [Learning Path](docs/learning-path.zh-CN.md)

LightClaw connects Feishu (Card JSON 2.0 over long connections) and Slack (Socket Mode) to a deterministic TypeScript agent runtime. Built on top of `pi-mono`'s model, agent-loop, and session primitives, LightClaw enforces a strict engineering boundary: **probabilistic models propose reasoning and tool arguments, while deterministic host code governs state persistence, capability authorization, crash recovery, and artifact-verified task completion.**

> Scope note: `packages/lightclaw` ships as a clean personal-agent runtime without embedded benchmark CLI entrypoints (enforced by `test/product-scope.test.ts`). The reproducible 3,480-item layered memory evaluation suite lives in [`../../eval/`](../../eval/report.md).

---

## Highlights

- **Verifiable long-running goals (`GoalStore`):** Schema 2 goal state is stored outside the writable workspace (`<control>/<channel>/goal.json`). Calling `goal_complete` triggers deterministic verification (`passed / failed / inconclusive`) against baseline SHA-256 file hashes, Docker-isolated test commands (with pre/post `sourcePaths` snapshot re-verification), or creator-bound `attemptId` confirmation.
- **Dual-budget layered memory & runtime abstention guard (`src/memory/`):** Standing `MEMORY.md` indexes obey a `4 KiB / 1,800-char` dual budget and promote `[rule]`, `[priority: high]`, and `[supersedes: ...]` entries when overflowing (scanning up to `64 KiB`). Detailed notes live under `memory/` with explicit `supersedes` single-active-truth chains, backed by `memory_search` (content-first tiering + per-file round-robin), `memory_lint` (10 deterministic structural checks), and `withMemoryAbstentionGuard` (intercepting premature "unrecorded" abstentions once per run when unopened leads exist while preserving draft token/cost usage via `structuredClone`).
- **Defense-in-depth tool policy & container sandbox:** Declarative capability grants (`fs:read`, `fs:write`, `exec`, `upload`, `goal:control`), danger-pattern adjudication, and parameter-digest-bound 128-bit one-shot `ApprovalTicket`s (`sha256(channelId + "\0" + toolName + "\0" + argsDigest)`). Supports shared or per-channel non-root, `--network none`, `--cap-drop ALL` Docker containers supervised by `docker-supervisor.py`, host `O_NOFOLLOW` pinned-descriptor attachment I/O, `<channelDir>/scratch/.tool-logs/` truncated output archives, and `48 KiB` UTF-8 boundary chunked `.tmp` + `mv -f` atomic file writes (`src/tools/atomic-write.ts`).
- **Crash-safe admission & idempotency (`DurableInbox`):** A parent-held kernel `fcntl.flock` (`instance.lock`) enforces single-instance ownership. Inbound messages and scheduled events are persisted before execution (`queued -> running -> completed | unknown`); interrupted or uncertain runs enter `unknown` quarantine and pause automatic replay until reconciled via `/recover`.
- **Pre-first-token failover & cache-aware FinOps (`ModelRouter` & `pricing.ts`):** `ModelRouter` switches to fallback models only before actionable output is emitted. `pricing.ts` supports custom per-million rates and off-peak multipliers (`LIGHTCLAW_MODEL_PRICING_JSON`), weighted `cacheRead` token budgeting (`LIGHTCLAW_CACHE_READ_TOKEN_WEIGHT`), per-run (`LIGHTCLAW_RUN_MAX_COST`) and cumulative per-goal (`GoalState.usage` / `LIGHTCLAW_GOAL_MAX_COST`) cost circuit breakers, two-tier redacted tool auditing, and OTLP/JSON spans.
- **Feishu Card JSON 2.0 & pre-execution `/prompt` gate:** Feishu runs stream updates through `800 ms` throttled `im.v1.message.patch` Card JSON 2.0 views (`src/feishu-cards.ts`) featuring semantic status headers, collapsible tool traces, usage/cache/cost footers, and actor-authenticated `run_stop`, `approval_decide`, and `goal_control` callbacks. The optional `/prompt` form isolates candidate rewriting from the main session and enforces literal preservation (`validateProtectedLiterals`) plus an independent tool-free constraint review (`REVIEW_SYSTEM`).

---

## Quick Start

### Prerequisites

LightClaw requires **Node.js >= 22.19.0**, npm, a Linux or macOS host, and host **Python 3.9+** (required on the host for POSIX `flock` locking and `O_NOFOLLOW` attachment readers; container Python does not replace host Python). Running tools inside the container sandbox additionally requires a running Docker engine.

### 1. Install dependencies and create the sandbox container

```bash
git clone https://github.com/Xxly959/Light-Claw.git
cd Light-Claw
npm install
mkdir -p lightclaw-data
bash packages/lightclaw/docker.sh create ./lightclaw-data
```

### 2. Start from `.env` template (recommended)

Do not overwrite an existing `.env`. For initial setup from the repository root:

```bash
cp packages/lightclaw/config.env.example .env
# Edit .env locally with your platform credentials and model configuration
bash scripts/start-lightclaw.sh --sandbox=docker:lightclaw-sandbox
```

`scripts/start-lightclaw.sh` loads `.env` from the repository root. Invoking `packages/lightclaw/src/main.ts` directly reads only the current process environment and pi's auth store (`~/.pi/lightclaw/auth.json`). The template defaults to `LIGHTCLAW_SANDBOX=host`; create the Docker container first before switching to `docker:lightclaw-sandbox`. Custom gateway models can be registered via `LIGHTCLAW_MODELS_FILE` (see [Deployment Guide](docs/deployment.zh-CN.md)).

### 3. Direct CLI launch

```bash
export LIGHTCLAW_MODEL_PROVIDER=deepseek
export LIGHTCLAW_MODEL_ID=deepseek-v4-flash
export DEEPSEEK_API_KEY='your-key'
# For a custom OpenAI-compatible gateway:
# export OPENAI_BASE_URL='https://your-openai-compatible-gateway.example/v1'
# export OPENAI_API_KEY='your-gateway-key'

export LIGHTCLAW_TRANSPORT=feishu
export LIGHTCLAW_FEISHU_APP_ID='cli_xxx'
export LIGHTCLAW_FEISHU_APP_SECRET='xxx'
npx tsx packages/lightclaw/src/main.ts --sandbox=docker:lightclaw-sandbox ./lightclaw-data
```

- **Feishu setup:** Enable the bot capability, subscribe to `im.message.receive_v1` and `card.action.trigger` over a long connection, grant message read/send/patch permissions, and use a client supporting Card JSON 2.0. Send a direct message or `@mention` the bot in a group.
- **Slack setup:** Enable Socket Mode and configure events and scopes following the [Slack Setup Guide](docs/slack-bot-minimal-guide.md):
  ```bash
  export LIGHTCLAW_TRANSPORT=slack
  export LIGHTCLAW_SLACK_APP_TOKEN='xapp-xxx'
  export LIGHTCLAW_SLACK_BOT_TOKEN='xoxb-xxx'
  npx tsx packages/lightclaw/src/main.ts --sandbox=docker:lightclaw-sandbox ./lightclaw-data
  ```

Docker tool containers use `--network none` by default; set `LIGHTCLAW_SANDBOX_NETWORK=bridge` before creating the container when tools require network access. Container network isolation does not affect the host agent's platform or model connections.

---

## Long-Running Goals, Budgets, and FinOps

Send these commands in a direct message or group mention (or use the inline buttons on Feishu Goal/Run cards):

```text
/goal bring unit-test coverage of the parser to 90%
/goal create {"objective":"write a report","acceptance":{"files":[{"path":"scratch/report.md","contains":["Conclusion"],"changed":true}]}}
/goal status
/goal pause
/goal resume
/goal cancel
```

- **Manual vs. automatic acceptance:** Natural-language goals enter `awaiting_confirmation` when the model calls `goal_complete`; the creating platform user confirms the specific attempt via the Feishu card button or `/goal confirm <goalId> <attemptId>`. Automatic contracts are fixed at creation: file rules compare SHA-256 digests against creation baselines and check required substrings; Docker-only command rules execute under `/workspace/<channel>` within the shared tool/time budget and re-verify `sourcePaths` snapshots before and after execution.
- **Protected control root:** Schema 2 state lives outside the workspace at `~/.pi/lightclaw/control/<SHA-256 of canonical workspace>/<channel>/goal.json` (overridable via `LIGHTCLAW_CONTROL_DIR`). Startup refuses Docker mounts that overlap the control directory. Legacy workspace `goal.json` files must be migrated offline via `lightclaw-goal-migrate`.

### Goal, Run, and FinOps Configuration

| Variable | Default | Meaning |
| :--- | ---: | :--- |
| `LIGHTCLAW_GOAL_MAX_CYCLES` | `8` | Maximum cycles for a single goal |
| `LIGHTCLAW_GOAL_MAX_FAILURES` | `2` | Consecutive failed cycles before pausing |
| `LIGHTCLAW_GOAL_MAX_STALE_CYCLES` | `2` | Cycles without a progress update before pausing |
| `LIGHTCLAW_GOAL_MAX_COST` | unset | Cumulative cost ceiling across goal cycles (`GoalState.usage`), pausing when reached |
| `LIGHTCLAW_RUN_MAX_DURATION_MS` | `300000` | Model/tool phase deadline per run in milliseconds |
| `LIGHTCLAW_RUN_MAX_TOOL_CALLS` | `100` | Permitted tool calls per run before blocking the next side effect |
| `LIGHTCLAW_RUN_MAX_TOKENS` | `100000` | Effective budget tokens per run before stopping further work |
| `LIGHTCLAW_CACHE_READ_TOKEN_WEIGHT` | `1` | Weight applied to `cacheRead` tokens when computing `LIGHTCLAW_RUN_MAX_TOKENS` (e.g. `0.1`) |
| `LIGHTCLAW_RUN_MAX_COST` | unset | Per-run cost ceiling before stopping further work |
| `LIGHTCLAW_MODEL_PRICING_JSON` | unset | Per-million `input`/`output`/`cacheRead`/`cacheWrite` rate overrides and `multiplier` by `provider/model`, `modelId`, or `*` |
| `LIGHTCLAW_MODEL_FALLBACKS` | unset | Comma-separated `provider/model` fallback chain (switches only before first actionable output) |
| `LIGHTCLAW_BASH_TIMEOUT_SECONDS` | `120` | Default shell timeout in seconds when omitted by the tool call |
| `LIGHTCLAW_PLATFORM_TIMEOUT_MS` | `30000` | Platform API request timeout in milliseconds |
| `LIGHTCLAW_FEISHU_CARD_PATCH_MS` | `800` | Throttle interval in milliseconds for Feishu Card JSON 2.0 `im.v1.message.patch` updates |
| `LIGHTCLAW_MEMORY_ABSTENTION_GUARD` | `true` | Enable runtime deterministic forced-read guard when unopened `memory_search` leads exist |
| `LIGHTCLAW_QUEUE_MAX_PENDING` | `5` | Pending tasks per channel, excluding the actively running task |
| `LIGHTCLAW_QUEUE_MAX_WAIT_MS` | `300000` | Maximum queue wait time in milliseconds before expiry |
| `LIGHTCLAW_CHANNEL_CACHE_MAX_ENTRIES` | `128` | Retained channel states and transport queues per cache |
| `LIGHTCLAW_CHANNEL_CACHE_IDLE_TTL_MS` | `900000` | Idle cache retention in milliseconds before disposal |

---

## Workspace Layout and Closed-Loop Layered Memory

```text
lightclaw-data/
├── MEMORY.md                        # Global standing memory index (<= 4 KiB / 1,800 chars)
├── .shared/memory/                  # Read-only shared topical notes (*.md)
├── settings.json                    # Agent settings
├── events/                          # Scheduled wake-up events
└── <channel-id>/
    ├── MEMORY.md                    # Channel standing memory index
    ├── memory/                      # Channel topical notes (*.md)
    ├── log.jsonl                    # Searchable chat history
    ├── context.jsonl                # Structured model session context
    ├── attachments/                 # Validated inbound attachments
    ├── scratch/                     # Scratch files & .tool-logs/ truncated tool outputs
    └── skills/                      # Channel-specific skills
```

1. **Priority-promoted standing index (`src/memory-loader.ts`):** On every run, LightClaw reads global and channel `MEMORY.md` with `O_NOFOLLOW` and injects up to `4 KiB` of complete UTF-8 lines. When an index exceeds `4 KiB`, it scans up to `64 KiB` and promotes `- [rule]`, `[priority: high]`, and `[supersedes: ...]` lines ahead of regular bullets before packing into the `4 KiB` budget.
2. **Tiered round-robin retrieval (`memory_search`):** Searches scoped memory files (`.shared/memory/`, channel `MEMORY.md`, and channel `memory/`), ranking substantive content lines ahead of `#` headings and Markdown directory links and diversifying hits across files via round-robin selection.
3. **Deterministic layout lint (`memory_lint`):** Checks `4 KiB` byte and `1,800`-char index budgets, cross-channel escaping links (`escapesChannelScope`), dangling links, unlinked orphan notes, duplicate bullets, conflict markers, and `[id: ...]` / `[supersedes: ...]` stale, forked, or cyclic revision chains.
4. **Lossless runtime abstention guard (`withMemoryAbstentionGuard`):** When `memory_search` leaves unopened candidate notes and the model drafts a premature "unrecorded/unknown" reply without calling tools, the stream wrapper discards the draft (preventing UI card flicker), clones `draft.usage` onto a synthesized `toolUse` message for lossless token/cost accounting, forces up to 3 `read` calls, and logs a `memory_guard_triggered` audit event. See the full 3,480-item formal evaluation in [`../../eval/report.md`](../../eval/report.md).

---

## Security Policy, Sandbox Boundaries, and Recovery

- **Per-channel containers & policy:** Configure `LIGHTCLAW_CHANNEL_POLICY_JSON`, `LIGHTCLAW_CHANNEL_POLICY_MAP_JSON`, `LIGHTCLAW_TRUSTED_USER_IDS`, and `LIGHTCLAW_CHANNEL_CONTAINERS_JSON` (with `LIGHTCLAW_SANDBOX_FALLBACK=deny` when strict per-channel container mounting is required). With `LIGHTCLAW_POLICY_MODE=enforce`, calls matching danger rules issue a 128-bit one-shot `ApprovalTicket` that can be approved or denied from the Feishu card or via `/approve <id>`. Changed arguments alter the SHA-256 signature and require fresh approval.
- **Chunked atomic writes & tool logs:** `write` and `edit` stream through `writeExecutorFileAtomic` (`src/tools/atomic-write.ts`) in `48 KiB` UTF-8 codePoint-aligned chunks to a sibling temporary file followed by `mv -f`, avoiding Linux `MAX_ARG_STRLEN` (`128 KiB` `E2BIG`) errors while leaving `docker-supervisor.py`'s `stdin` heartbeat channel untouched. Truncated tool outputs are archived under `<channelDir>/scratch/.tool-logs/` (verified symlink-free via `lstatSync`) so container tools can inspect them at `/workspace/<channelId>/scratch/.tool-logs/...`.
- **Pinned-descriptor attachment boundary:** Host attachment reads (`src/attachment-reader.py`) traverse from `/` using `dir_fd` with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC`, enforce a `20 MiB` regular-file limit (`st_nlink == 1`), and verify unchanged `fstat` fingerprints before and after reading.
- **Single-instance recovery & audit:** Authoritative audit records live outside the workspace under `<control>/.audit/` (`runs.jsonl`, `tool-calls.jsonl`, `spans.jsonl`, and opt-in `0600` `payloads/`). Query tool audits via `npx tsx packages/lightclaw/src/audit/cli.ts ./lightclaw-data --last=20`. Interrupted runs are quarantined as `unknown` in `DurableInbox` for `/recover` reconciliation; see [Recovery Guide](docs/recovery.zh-CN.md) and [Deployment Guide](docs/deployment.zh-CN.md).

---

## Pre-Execution Prompt Preview and Constraint Review (`/prompt`)

Ordinary chat messages execute directly without automatic rewriting. In Feishu, send `@bot 任务入口` (or `/prompt-entry`) to post a pinnable entry card, or send `/prompt [prefill]` to open an actor-bound form:

1. Enter up to 1,000 UTF-16 units and choose either direct execution or preview optimization.
2. Preview optimization runs in an isolated, tool-free request (`context: null`, up to 2,048 output tokens) that returns structured JSON (`taskType`, `prompt`, `changes`, `assumptions`, `openQuestions`). Host code enforces literal preservation of code blocks, inline code, URLs, file paths, `{{variables}}`, and numbers (`validateProtectedLiterals`), followed by a separate tool-free constraint review (`REVIEW_SYSTEM`, up to 1,024 output tokens) that blocks scope or authorization escalation.
3. Explanations (`changes`, `assumptions`, `openQuestions`) are rendered as plain text on the preview card and are excluded from the main Agent session. Only the creator's confirmed text (editable up to 12,000 UTF-16 units) enters `context.jsonl` as a user turn. Set `LIGHTCLAW_FEATURE_OPTIMIZATION=false` to disable the optimization form.

---

## Development and Verification

Run workspace-wide static formatting and type checks from the repository root, and run targeted offline Vitest suites from `packages/lightclaw` (set `TMPDIR=/private/tmp` on macOS so control paths do not traverse `/tmp -> /private/tmp` symlinks):

```bash
npm run check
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
