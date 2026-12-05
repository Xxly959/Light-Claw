# LightClaw MCP Client 接入说明

LightClaw 内置零额外第三方协议依赖的 **Fail-Closed MCP Client**（协议版本 `2025-03-26`，兼容 `2024-11-05`），支持 `stdio` 本地子进程与 `Streamable HTTP` 远端端点，并将外部工具统一纳入 LightClaw 现有的**能力裁决、128-bit 参数绑定一次性审批票据与双层审计链路**。

---

## 1. 配置方式（二选一）

可通过以下任一环境变量配置（两者同时设置会在启动时直接报错）：

- `LIGHTCLAW_MCP_SERVERS_JSON`：内联 JSON 对象。
- `LIGHTCLAW_MCP_CONFIG_FILE`：JSON 文件路径（通过 `O_NOFOLLOW` 打开，拒绝符号链接，单文件上限 1 MiB）。支持 `{ "mcpServers": { ... } }` 或直接以 `{ "<serverId>": { ... } }` 作为顶层对象。

### 配置示例

```json
{
  "mcpServers": {
    "docs": {
      "transport": "stdio",
      "command": "node",
      "args": ["/opt/mcp/docs-server.mjs"],
      "capabilities": ["mcp:read"],
      "allowedTools": ["search_docs", "get_doc"],
      "readOnlyTools": ["search_docs", "get_doc"],
      "channels": ["oc_xxx"],
      "env": {
        "DOCS_API_KEY": "${DOCS_API_KEY}"
      },
      "timeoutMs": 30000,
      "maxTools": 64
    },
    "tracker": {
      "transport": "http",
      "url": "https://mcp.example.com/mcp",
      "capabilities": ["mcp:read", "mcp:write"],
      "allowedTools": ["list_issues", "create_issue"],
      "readOnlyTools": ["list_issues"],
      "headers": {
        "Authorization": "Bearer ${TRACKER_MCP_TOKEN}"
      }
    }
  }
}
```

### 字段说明

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `<serverId>` | 是 | `1-24` 位小写字母、数字、`-`、`_`，且不能包含双下划线 `__` |
| `transport` | 是 | `"stdio"` 或 `"http"` |
| `capabilities` | 是 | 非空数组，仅允许 `"mcp:read"`、`"mcp:write"`；缺省或为空启动时直接拒绝 |
| `enabled` | 否 | 默认 `true`；设为 `false` 时不建立连接 |
| `allowedTools` | 否 | 远端工具名白名单；设置后未列出的远端工具不会暴露给模型 |
| `readOnlyTools` | 否 | 明确认证为只读的工具白名单；要求 `capabilities` 含 `"mcp:read"`，且若配置了 `allowedTools` 则必须为其子集 |
| `channels` | 否 | 允许使用该 server 工具的频道 ID 白名单；省略则对所有频道可见 |
| `timeoutMs` | 否 | 单次 MCP 请求超时（`1000`–`300000` ms，默认 `30000`） |
| `maxTools` | 否 | 单个 server 最多发现工具数（`1`–`256`，默认 `64`） |
| `stdio` 专属 | 是 | `command`（必填）、`args`（`string[]`）、`cwd`、`env`（支持 `${VAR}` 占位符） |
| `http` 专属 | 是 | `url`（仅 `http://` / `https://`，禁止内嵌用户名密码）、`headers`（禁止换行符，支持 `${VAR}` 占位符） |

---

## 2. Fail-Closed 权限模型与审批流程

1. **工具命名**：注册到模型时的工具名统一规范为 `mcp__<serverId>__<toolName>`（截断至 64 字符内并附确定性 SHA-256 后缀，防止与内置工具 `bash` / `read` / `write` / `edit` / `attach` / `goal_*` / `memory_*` 冲突）。
2. **默认全审批**：未列入 `readOnlyTools` 的外部 MCP 工具（无论远端是否自带 `readOnlyHint`）一律标记需要人工审批，调用时先被拦截并签发绑定 `(channelId, toolName, argsDigest)` 的一次性 `/approve <ticketId>` 票据；修改任意参数或票据消费后再次调用都会重新拦截。
3. **只读白名单直通条件**：仅当工具同时满足「列入 `readOnlyTools`」「当前频道授予 `mcp:read`」「触发者为 `trusted`」「频道审批策略不为 `always`」「参数路径未命中凭据/密钥敏感规则」时才允许免审批直通。
4. **频道能力隔离**：可通过 `LIGHTCLAW_CHANNEL_POLICY_JSON` 与 `LIGHTCLAW_CHANNEL_POLICY_MAP_JSON` 按频道分别授予或收回 `mcp:read`、`mcp:write`。
5. **双层审计**：所有 MCP 工具调用（含 `allow` / `approve` / `deny` 及执行耗时）均写入 `<control>/.audit/tool-calls.jsonl`；超过 50 KiB / 2,000 行的文本输出会截断并归档至 `<channelDir>/scratch/.tool-logs/lightclaw-mcp-*.log`（权限 `0600`）。

---

## 3. 安全与隔离边界

- **环境变量隔离（`stdio`）**：子进程只继承最小安全基线（`PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`LC_ALL`、`TZ`、`TMPDIR`、`NODE_ENV`、`SSL_CERT_FILE`、`NODE_EXTRA_CA_CERTS`）及显式配置的 `env`，不会将宿主 `LIGHTCLAW_*` 或模型 API Key 透传给外部 MCP 进程。
- **密钥延迟解析**：`env` 与 `headers` 中的 `${ENV_VAR}` 仅在加载配置时做语法检查，在建立传输连接时按需解析，确保 `--isolation-report` 无凭证运行不报错、不落盘明文密钥。
- **容器边界提示**：`bash` 等内置文件/命令工具运行在频道 Docker 容器（`--network none`、`--cap-drop ALL`）中，而 `stdio` MCP 子进程运行在宿主机、`http` MCP 连接外部端点，**不受频道 Docker 容器网络隔离限制**。`lightclaw --isolation-report` 会显式统计已启用的 MCP server 数量及暴露边界。
- **防重复副作用**：HTTP 传输仅在服务端返回 `404`（会话过期且调用未执行）时执行一次单飞重连重试；传输在请求发出后意外断开不会自动重试非白名单调用。

---

## 4. 当前协议与功能边界

- 支持 `tools` 能力面（`initialize`、`notifications/initialized`、`tools/list` 分页、`tools/call`、`notifications/cancelled`、`ping`）。
- 服务端发起的反向请求仅响应 `ping`，`sampling/createMessage`、`roots/list` 等一律返回 `-32601 Method not found`。
- 暂不支持 MCP `resources` / `prompts` 订阅面板及浏览器 OAuth 授权流；远端 HTTP 鉴权请通过 `${ENV_VAR}` 注入静态请求头或令牌。
