import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import type { McpCapability, McpServerConfig } from "./types.js";

export const MCP_CAPABILITIES: readonly McpCapability[] = ["mcp:read", "mcp:write"];

const MAX_CONFIG_FILE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_TOOLS = 64;
const MAX_ALLOWED_TOOLS = 256;
const DEFAULT_MAX_CONCURRENT_CALLS = 4;
const MAX_ALLOWED_CONCURRENT_CALLS = 32;
const SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const CHANNEL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const ENV_VAR_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const PLACEHOLDER_SCAN = /\$\{([^}]*)\}/g;

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 校验字符串中的 `${VAR_NAME}` 占位符语法。
 * 配置加载阶段只检查语法，不读取宿主机密钥，确保 `--isolation-report` 无凭证运行。
 */
export function validateTemplateString(raw: string, fieldName: string): void {
	let index = 0;
	while (index < raw.length) {
		const open = raw.indexOf("${", index);
		if (open === -1) break;
		const close = raw.indexOf("}", open + 2);
		if (close === -1) {
			throw new Error(`${fieldName} 含未闭合的环境变量占位符`);
		}
		const varName = raw.slice(open + 2, close);
		if (!ENV_VAR_PATTERN.test(varName)) {
			throw new Error(`${fieldName} 的环境变量占位符非法：${varName || "(空)"}`);
		}
		index = close + 1;
	}
}

/**
 * 在连接阶段懒解析 `${VAR_NAME}` 占位符。缺失时只报变量名，不输出任何密钥值。
 */
export function resolveTemplateString(raw: string, env: NodeJS.ProcessEnv, fieldName: string): string {
	validateTemplateString(raw, fieldName);
	return raw.replace(PLACEHOLDER_SCAN, (_match, varName: string) => {
		const resolved = env[varName];
		if (resolved === undefined || resolved === "") {
			throw new Error(`${fieldName} 引用的环境变量 ${varName} 未设置或为空`);
		}
		return resolved;
	});
}

/**
 * 规范化外部 MCP 工具名为合法的函数调用名（`^[A-Za-z0-9_-]{1,64}$`）。
 * 过长时保留前缀并追加 8 位确定性 SHA-256 后缀。
 */
export function normalizeMcpToolName(serverId: string, remoteToolName: string): string {
	const sanitized = remoteToolName.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+|_+$/g, "") || "tool";
	const rawName = `mcp__${serverId}__${sanitized}`;
	if (rawName.length <= 64) return rawName;
	const hash = createHash("sha256").update(`${serverId}\u0000${remoteToolName}`).digest("hex").slice(0, 8);
	const prefixLimit = 64 - 1 - hash.length;
	const prefix = rawName.slice(0, prefixLimit).replace(/_+$/g, "");
	return `${prefix}_${hash}`;
}

function parseCapabilities(raw: unknown, serverId: string): readonly McpCapability[] {
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new Error(`MCP server ${serverId} 必须显式声明非空 capabilities（mcp:read / mcp:write）`);
	}
	const result: McpCapability[] = [];
	for (const item of raw) {
		if (!MCP_CAPABILITIES.includes(item as McpCapability)) {
			throw new Error(`MCP server ${serverId}.capabilities 含未知能力：${String(item)}`);
		}
		if (!result.includes(item as McpCapability)) result.push(item as McpCapability);
	}
	return result;
}

function parseOptionalStringList(raw: unknown, fieldName: string, pattern?: RegExp): readonly string[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) throw new Error(`${fieldName} 必须是字符串数组`);
	const result: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string" || !entry.trim()) {
			throw new Error(`${fieldName} 不能包含空字符串`);
		}
		const trimmed = entry.trim();
		if (pattern && !pattern.test(trimmed)) {
			throw new Error(`${fieldName} 含非法条目：${trimmed}`);
		}
		if (!result.includes(trimmed)) result.push(trimmed);
	}
	return result;
}

function parseBoundedInteger(raw: unknown, fallback: number, min: number, max: number, fieldName: string): number {
	if (raw === undefined) return fallback;
	if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min || raw > max) {
		throw new Error(`${fieldName} 必须是 ${min} 到 ${max} 之间的整数`);
	}
	return raw;
}

function parseStringRecord(
	raw: unknown,
	fieldName: string,
	options: { forbidCrLf?: boolean } = {},
): Readonly<Record<string, string>> {
	if (raw === undefined) return {};
	if (!isRecord(raw)) throw new Error(`${fieldName} 必须是键值对对象`);
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!key.trim()) throw new Error(`${fieldName} 不能包含空键名`);
		if (typeof value !== "string") throw new Error(`${fieldName}.${key} 的值必须是字符串`);
		if (options.forbidCrLf && (/[\r\n]/.test(key) || /[\r\n]/.test(value))) {
			throw new Error(`${fieldName}.${key} 不能包含换行符`);
		}
		validateTemplateString(value, `${fieldName}.${key}`);
		result[key] = value;
	}
	return result;
}

function parseServerEntry(serverId: string, raw: unknown): McpServerConfig {
	if (!SERVER_ID_PATTERN.test(serverId) || serverId.includes("__")) {
		throw new Error(`MCP server ID 非法：${serverId}（仅支持 1-24 位小写字母/数字/-/_，且不能包含双下划线 "__"）`);
	}
	if (!isRecord(raw)) throw new Error(`MCP server ${serverId} 配置必须是对象`);

	const enabled = raw.enabled === undefined ? true : raw.enabled;
	if (typeof enabled !== "boolean") throw new Error(`MCP server ${serverId}.enabled 必须是布尔值`);

	const transport = raw.transport;
	if (transport !== "stdio" && transport !== "http") {
		throw new Error(`MCP server ${serverId}.transport 只支持 stdio 或 http`);
	}

	const capabilities = parseCapabilities(raw.capabilities, serverId);
	const allowedTools = parseOptionalStringList(raw.allowedTools, `MCP server ${serverId}.allowedTools`);
	const readOnlyTools = parseOptionalStringList(raw.readOnlyTools, `MCP server ${serverId}.readOnlyTools`) ?? [];
	const channels = parseOptionalStringList(raw.channels, `MCP server ${serverId}.channels`, CHANNEL_ID_PATTERN);
	const timeoutMs = parseBoundedInteger(
		raw.timeoutMs,
		DEFAULT_TIMEOUT_MS,
		MIN_TIMEOUT_MS,
		MAX_TIMEOUT_MS,
		`MCP server ${serverId}.timeoutMs`,
	);
	const maxTools = parseBoundedInteger(
		raw.maxTools,
		DEFAULT_MAX_TOOLS,
		1,
		MAX_ALLOWED_TOOLS,
		`MCP server ${serverId}.maxTools`,
	);
	const maxConcurrentCalls = parseBoundedInteger(
		raw.maxConcurrentCalls,
		DEFAULT_MAX_CONCURRENT_CALLS,
		1,
		MAX_ALLOWED_CONCURRENT_CALLS,
		`MCP server ${serverId}.maxConcurrentCalls`,
	);

	if (readOnlyTools.length > 0 && !capabilities.includes("mcp:read")) {
		throw new Error(`MCP server ${serverId} 声明了 readOnlyTools，但 capabilities 未包含 mcp:read`);
	}
	if (allowedTools && readOnlyTools.some((toolName) => !allowedTools.includes(toolName))) {
		throw new Error(`MCP server ${serverId}.readOnlyTools 必须是 allowedTools 的子集`);
	}

	const common = {
		id: serverId,
		enabled,
		capabilities,
		allowedTools,
		readOnlyTools,
		channels,
		timeoutMs,
		maxTools,
		maxConcurrentCalls,
	};

	if (transport === "stdio") {
		if (typeof raw.command !== "string" || !raw.command.trim()) {
			throw new Error(`MCP server ${serverId}.command 必须是非空字符串`);
		}
		const args = raw.args === undefined ? [] : raw.args;
		if (!Array.isArray(args) || args.some((entry) => typeof entry !== "string")) {
			throw new Error(`MCP server ${serverId}.args 必须是字符串数组`);
		}
		if (raw.cwd !== undefined && (typeof raw.cwd !== "string" || !raw.cwd.trim())) {
			throw new Error(`MCP server ${serverId}.cwd 必须是非空字符串`);
		}
		const env = parseStringRecord(raw.env, `MCP server ${serverId}.env`);
		return {
			...common,
			transport: "stdio",
			command: raw.command.trim(),
			args: [...args],
			cwd: typeof raw.cwd === "string" ? raw.cwd.trim() : undefined,
			env,
		};
	}

	if (typeof raw.url !== "string" || !raw.url.trim()) {
		throw new Error(`MCP server ${serverId}.url 必须是非空字符串`);
	}
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(raw.url.trim());
	} catch {
		throw new Error(`MCP server ${serverId}.url 不是合法 URL`);
	}
	if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
		throw new Error(`MCP server ${serverId}.url 只支持 http 或 https 协议`);
	}
	if (parsedUrl.username !== "" || parsedUrl.password !== "") {
		throw new Error(`MCP server ${serverId}.url 不能内嵌用户名或密码，请改用 headers 占位符`);
	}
	const headers = parseStringRecord(raw.headers, `MCP server ${serverId}.headers`, { forbidCrLf: true });
	return {
		...common,
		transport: "http",
		url: parsedUrl.toString(),
		headers,
	};
}

function readConfigFileNoFollow(filePath: string): string {
	let fd: number;
	try {
		fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		throw new Error(
			`无法打开 LIGHTCLAW_MCP_CONFIG_FILE（${filePath}）：${error instanceof Error ? error.message : String(error)}`,
		);
	}
	try {
		const info = fstatSync(fd);
		if (!info.isFile()) {
			throw new Error(`LIGHTCLAW_MCP_CONFIG_FILE 必须是常规文件：${filePath}`);
		}
		if (info.size > MAX_CONFIG_FILE_BYTES) {
			throw new Error(`LIGHTCLAW_MCP_CONFIG_FILE 超过 ${MAX_CONFIG_FILE_BYTES} 字节限制`);
		}
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

function parseRawMcpJson(rawText: string, sourceName: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		throw new Error(`${sourceName} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord(parsed)) {
		throw new Error(`${sourceName} 必须是 JSON 对象`);
	}
	if ("mcpServers" in parsed) {
		if (!isRecord(parsed.mcpServers)) {
			throw new Error(`${sourceName}.mcpServers 必须是 JSON 对象`);
		}
		return parsed.mcpServers;
	}
	return parsed;
}

export function loadMcpServerConfigs(env: NodeJS.ProcessEnv = process.env): Record<string, McpServerConfig> {
	const inlineJson = env.LIGHTCLAW_MCP_SERVERS_JSON?.trim();
	const configFile = env.LIGHTCLAW_MCP_CONFIG_FILE?.trim();

	if (inlineJson && configFile) {
		throw new Error("LIGHTCLAW_MCP_SERVERS_JSON 与 LIGHTCLAW_MCP_CONFIG_FILE 不能同时配置，请只保留一个来源");
	}
	if (!inlineJson && !configFile) return {};

	const sourceMap = inlineJson
		? parseRawMcpJson(inlineJson, "LIGHTCLAW_MCP_SERVERS_JSON")
		: parseRawMcpJson(readConfigFileNoFollow(configFile!), "LIGHTCLAW_MCP_CONFIG_FILE");

	const result: Record<string, McpServerConfig> = {};
	for (const [serverId, entry] of Object.entries(sourceMap)) {
		result[serverId] = parseServerEntry(serverId, entry);
	}
	return result;
}
