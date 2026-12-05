import { randomBytes } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import type { ImageContent, TextContent } from "@mariozechner/pi-ai";
import type { TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { TOOL_CAPABILITIES } from "../policy/capabilities.js";
import { redactSecrets } from "../redaction.js";
import { releaseArchiveReservation, reserveArchiveBytes } from "../resource-policy.js";
import { resolveSafeToolArchiveFile, type ToolArchiveConfig } from "../sandbox.js";
import { formatSize, truncateHead } from "../tools/truncate.js";
import { McpClient } from "./client.js";
import { normalizeMcpToolName, resolveTemplateString } from "./config.js";
import { StreamableHttpMcpTransport } from "./transport-http.js";
import { StdioMcpTransport } from "./transport-stdio.js";
import {
	type LightClawMcpAgentTool,
	type McpCallToolResult,
	type McpServerConfig,
	type McpServerSnapshot,
	type McpServerStatus,
	McpSessionExpiredError,
	type McpToolDefinition,
	type McpTransport,
} from "./types.js";

const MAX_IMAGE_BASE64_CHARS = 7 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const BUILTIN_TOOL_NAMES = new Set(Object.keys(TOOL_CAPABILITIES));

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isBuiltinNameCollision(name: string): boolean {
	return BUILTIN_TOOL_NAMES.has(name) || name.startsWith("goal_") || name.startsWith("memory_");
}

function normalizeInputSchema(rawSchema: Record<string, unknown> | undefined): TSchema {
	const cloned: Record<string, unknown> = rawSchema ? structuredClone(rawSchema) : {};
	delete cloned.$schema;
	if (cloned.type === undefined) cloned.type = "object";
	if (cloned.type === "object" && !isRecord(cloned.properties)) {
		cloned.properties = {};
	}
	// Verify TypeBox Compile can process this schema at discovery time.
	Compile(cloned as unknown as TSchema);
	return cloned as unknown as TSchema;
}

function buildDefaultTransport(config: McpServerConfig, hostEnv: NodeJS.ProcessEnv): McpTransport {
	if (config.transport === "stdio") {
		const resolvedEnv: Record<string, string> = {};
		for (const [key, value] of Object.entries(config.env)) {
			resolvedEnv[key] = resolveTemplateString(value, hostEnv, `MCP server ${config.id}.env.${key}`);
		}
		return new StdioMcpTransport({
			command: config.command,
			args: config.args,
			cwd: config.cwd,
			env: resolvedEnv,
			defaultTimeoutMs: config.timeoutMs,
		});
	}

	const resolvedHeaders: Record<string, string> = {};
	for (const [key, value] of Object.entries(config.headers)) {
		resolvedHeaders[key] = resolveTemplateString(value, hostEnv, `MCP server ${config.id}.headers.${key}`);
	}
	return new StreamableHttpMcpTransport({
		url: config.url,
		headers: resolvedHeaders,
		defaultTimeoutMs: config.timeoutMs,
	});
}

function formatMcpContent(result: McpCallToolResult): { textOutput: string; images: ImageContent[] } {
	const textParts: string[] = [];
	const images: ImageContent[] = [];

	for (const block of result.content) {
		if (block.type === "text" && typeof block.text === "string") {
			textParts.push(block.text);
		} else if (block.type === "image") {
			if (
				typeof block.data === "string" &&
				block.data.length > 0 &&
				block.data.length <= MAX_IMAGE_BASE64_CHARS &&
				ALLOWED_IMAGE_MIME_TYPES.has(block.mimeType.toLowerCase())
			) {
				images.push({ type: "image", data: block.data, mimeType: block.mimeType.toLowerCase() });
			} else {
				textParts.push(`[omitted image: ${block.mimeType}]`);
			}
		} else if (block.type === "resource") {
			const resource = block.resource;
			if (typeof resource.text === "string") {
				textParts.push(`[resource ${resource.uri}]\n${resource.text}`);
			} else {
				textParts.push(`[resource ${resource.uri}${resource.mimeType ? ` (${resource.mimeType})` : ""}]`);
			}
		} else if (block.type === "resource_link") {
			const label = block.name ? `${block.name} (${block.uri})` : block.uri;
			textParts.push(`[resource_link ${label}${block.description ? `: ${block.description}` : ""}]`);
		} else if (block.type === "audio") {
			textParts.push(`[audio ${block.mimeType}, ${block.data.length} base64 chars]`);
		}
	}

	if (textParts.length === 0 && result.structuredContent) {
		textParts.push(JSON.stringify(result.structuredContent, null, 2));
	}

	return {
		textOutput: textParts.join("\n\n"),
		images,
	};
}

async function archiveFullMcpOutput(
	archiveConfig: ToolArchiveConfig | undefined,
	fullText: string,
	signal: AbortSignal | undefined,
): Promise<{ hostPath: string; visiblePath: string } | undefined> {
	if (!archiveConfig) return undefined;
	const id = randomBytes(8).toString("hex");
	const target = resolveSafeToolArchiveFile(archiveConfig, `lightclaw-mcp-${id}.log`);
	try {
		reserveArchiveBytes(target.hostPath, Buffer.byteLength(fullText, "utf8"));
		await writeFile(target.hostPath, fullText, { encoding: "utf8", signal, mode: 0o600, flag: "wx" });
		return target;
	} catch (error) {
		await rm(target.hostPath, { force: true }).catch(() => {});
		throw error;
	} finally {
		releaseArchiveReservation(target.hostPath);
	}
}

export interface McpManagerOptions {
	env?: NodeJS.ProcessEnv;
	onServerFault?: (serverId: string, error: string) => void;
	createTransport?: (config: McpServerConfig, env: NodeJS.ProcessEnv) => McpTransport;
}

export interface McpManager {
	start(): Promise<void>;
	getToolsForChannel(channelId: string, archiveConfig?: ToolArchiveConfig): LightClawMcpAgentTool[];
	status(): readonly McpServerSnapshot[];
	close(): Promise<void>;
}

interface ServerCallWaiter {
	resolve: (release: () => void) => void;
	reject: (error: Error) => void;
	cleanupAbort?: () => void;
	settled: boolean;
}

interface ManagedServerEntry {
	config: McpServerConfig;
	status: McpServerStatus;
	client?: McpClient;
	reconnectPromise?: Promise<McpClient>;
	activeCalls: number;
	callWaiters: ServerCallWaiter[];
	discoveredTools: McpToolDefinition[];
	normalizedTools: Array<{
		normalizedName: string;
		remote: McpToolDefinition;
		schema: TSchema;
		readOnlyAllowlisted: boolean;
		capabilities: readonly ("mcp:read" | "mcp:write")[];
		approvalReasons: readonly string[];
	}>;
	error?: string;
}

export function createMcpManager(
	servers: Readonly<Record<string, McpServerConfig>>,
	options: McpManagerOptions = {},
): McpManager {
	const hostEnv = options.env ?? process.env;
	const createTransport = options.createTransport ?? buildDefaultTransport;
	const entries = new Map<string, ManagedServerEntry>();
	let closed = false;

	for (const [serverId, config] of Object.entries(servers)) {
		entries.set(serverId, {
			config,
			status: config.enabled ? "error" : "disabled",
			activeCalls: 0,
			callWaiters: [],
			discoveredTools: [],
			normalizedTools: [],
		});
	}

	function releaseServerCallSlot(entry: ManagedServerEntry): void {
		entry.activeCalls = Math.max(0, entry.activeCalls - 1);
		const limit = entry.config.maxConcurrentCalls;
		while (entry.activeCalls < limit && entry.callWaiters.length > 0) {
			const next = entry.callWaiters.shift()!;
			next.cleanupAbort?.();
			if (next.settled) continue;
			next.settled = true;
			entry.activeCalls++;
			let released = false;
			next.resolve(() => {
				if (released) return;
				released = true;
				releaseServerCallSlot(entry);
			});
			break;
		}
	}

	async function acquireServerCallSlot(entry: ManagedServerEntry, signal?: AbortSignal): Promise<() => void> {
		if (signal?.aborted) throw new Error(`MCP server ${entry.config.id} 调用已取消`);
		const limit = entry.config.maxConcurrentCalls;
		if (entry.activeCalls < limit) {
			entry.activeCalls++;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				releaseServerCallSlot(entry);
			};
		}
		return await new Promise<() => void>((resolve, reject) => {
			const waiter: ServerCallWaiter = { resolve, reject, settled: false };
			if (signal) {
				const onAbort = () => {
					if (waiter.settled) return;
					waiter.settled = true;
					const idx = entry.callWaiters.indexOf(waiter);
					if (idx >= 0) entry.callWaiters.splice(idx, 1);
					reject(new Error(`MCP server ${entry.config.id} 并发排队已取消`));
				};
				signal.addEventListener("abort", onAbort, { once: true });
				waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
			}
			entry.callWaiters.push(waiter);
		});
	}

	async function connectEntry(entry: ManagedServerEntry): Promise<McpClient> {
		const transport = createTransport(entry.config, hostEnv);
		const client = new McpClient(transport, { defaultTimeoutMs: entry.config.timeoutMs });
		try {
			await client.connect(entry.config.timeoutMs);
			return client;
		} catch (error) {
			await client.close().catch(() => {});
			throw error;
		}
	}

	async function reconnectEntry(entry: ManagedServerEntry, expectedPrevious?: McpClient): Promise<McpClient> {
		if (closed) throw new Error(`MCP 管理器已关闭，无法重连 ${entry.config.id}`);
		if (entry.client && entry.client !== expectedPrevious && entry.client.isOpen) {
			return entry.client;
		}
		if (!entry.reconnectPromise) {
			entry.reconnectPromise = (async () => {
				const previous = entry.client;
				if (previous) {
					await previous.close().catch(() => {});
					if (entry.client === previous) entry.client = undefined;
				}
				const next = await connectEntry(entry);
				entry.client = next;
				entry.status = "connected";
				entry.error = undefined;
				return next;
			})().finally(() => {
				entry.reconnectPromise = undefined;
			});
		}
		return await entry.reconnectPromise;
	}

	async function start(): Promise<void> {
		closed = false;
		const usedToolNames = new Set<string>();

		const enabledEntries = [...entries.values()].filter((entry) => entry.config.enabled);
		await Promise.allSettled(
			enabledEntries.map(async (entry) => {
				try {
					const client = await connectEntry(entry);
					entry.client = client;
					entry.discoveredTools = await client.listTools({ maxTools: entry.config.maxTools });
					entry.status = "connected";
					entry.error = undefined;
				} catch (error) {
					await entry.client?.close().catch(() => {});
					entry.client = undefined;
					entry.discoveredTools = [];
					entry.status = "error";
					const detail = redactSecrets(error instanceof Error ? error.message : String(error));
					entry.error = detail;
					options.onServerFault?.(entry.config.id, detail);
				}
			}),
		);

		// Deterministic tool registration & global collision detection across servers.
		for (const entry of entries.values()) {
			entry.normalizedTools = [];
			if (entry.status !== "connected") continue;

			const allowed = entry.config.allowedTools ? new Set(entry.config.allowedTools) : undefined;
			const readOnlySet = new Set(entry.config.readOnlyTools);

			for (const remote of entry.discoveredTools) {
				if (allowed && !allowed.has(remote.name)) continue;

				const normalizedName = normalizeMcpToolName(entry.config.id, remote.name);
				if (isBuiltinNameCollision(normalizedName) || usedToolNames.has(normalizedName)) {
					options.onServerFault?.(
						entry.config.id,
						`MCP 工具名冲突，已跳过注册：${normalizedName}（来源 ${entry.config.id}:${remote.name}）`,
					);
					continue;
				}

				let schema: TSchema;
				try {
					schema = normalizeInputSchema(remote.inputSchema);
				} catch (error) {
					const detail = redactSecrets(error instanceof Error ? error.message : String(error));
					options.onServerFault?.(
						entry.config.id,
						`MCP 工具 ${entry.config.id}:${remote.name} 的参数 schema 无效，已跳过：${detail}`,
					);
					continue;
				}

				usedToolNames.add(normalizedName);
				const readOnlyAllowlisted = readOnlySet.has(remote.name);
				const capabilities: readonly ("mcp:read" | "mcp:write")[] = readOnlyAllowlisted
					? ["mcp:read"]
					: entry.config.capabilities.includes("mcp:write")
						? ["mcp:write"]
						: ["mcp:read"];
				const approvalReasons: readonly string[] = readOnlyAllowlisted
					? []
					: ["外部 MCP 工具未列入只读白名单，执行需要确认"];

				entry.normalizedTools.push({
					normalizedName,
					remote,
					schema,
					readOnlyAllowlisted,
					capabilities,
					approvalReasons,
				});
			}
		}
	}

	function getToolsForChannel(channelId: string, archiveConfig?: ToolArchiveConfig): LightClawMcpAgentTool[] {
		const tools: LightClawMcpAgentTool[] = [];
		for (const entry of entries.values()) {
			if (entry.status !== "connected") continue;
			if (entry.config.channels && !entry.config.channels.includes(channelId)) continue;

			for (const item of entry.normalizedTools) {
				const description = item.remote.description?.trim()
					? `[MCP ${entry.config.id}] ${item.remote.description.trim()}`
					: `[MCP ${entry.config.id}] External tool ${item.remote.name}`;
				tools.push({
					name: item.normalizedName,
					label: `${entry.config.id}:${item.remote.name}`,
					description,
					parameters: item.schema,
					capabilities: item.capabilities,
					approvalReasons: item.approvalReasons,
					mcpMeta: {
						serverId: entry.config.id,
						remoteToolName: item.remote.name,
						transport: entry.config.transport,
						readOnlyAllowlisted: item.readOnlyAllowlisted,
					},
					execute: async (_toolCallId, params, signal) => {
						if (closed) throw new Error(`MCP 管理器已关闭，拒绝调用 ${item.normalizedName}`);
						const releaseCallSlot = await acquireServerCallSlot(entry, signal);
						let result: McpCallToolResult;
						try {
							if (closed) throw new Error(`MCP 管理器已关闭，拒绝调用 ${item.normalizedName}`);
							let client = entry.client?.isOpen ? entry.client : await reconnectEntry(entry, entry.client);
							const args = isRecord(params) ? params : {};
							try {
								result = await client.callTool(item.remote.name, args, {
									timeoutMs: entry.config.timeoutMs,
									signal,
								});
							} catch (error) {
								// 仅当 HTTP 返回 404（会话在服务端未执行前已失效）时单飞重连并重试一次。
								if (error instanceof McpSessionExpiredError) {
									client = await reconnectEntry(entry, client);
									result = await client.callTool(item.remote.name, args, {
										timeoutMs: entry.config.timeoutMs,
										signal,
									});
								} else {
									throw error;
								}
							}
						} finally {
							releaseCallSlot();
						}

						const { textOutput, images } = formatMcpContent(result);
						const truncation = truncateHead(textOutput);
						let archived: { hostPath: string; visiblePath: string } | undefined;
						if (truncation.truncated && textOutput) {
							archived = await archiveFullMcpOutput(archiveConfig, textOutput, signal);
						}

						let renderedText = truncation.content;
						if (truncation.truncated && truncation.firstLineExceedsLimit) {
							renderedText = Buffer.from(textOutput, "utf8").subarray(0, 4096).toString("utf8");
						}
						if (truncation.truncated) {
							const noticePath = archived?.visiblePath ?? archived?.hostPath;
							const suffix = noticePath ? ` Full output: ${noticePath}` : "";
							renderedText += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).${suffix}]`;
						}

						if (result.isError) {
							throw new Error(renderedText.trim() || `MCP tool ${entry.config.id}:${item.remote.name} failed`);
						}

						const content: (TextContent | ImageContent)[] = [];
						if (renderedText || images.length === 0) {
							content.push({ type: "text", text: renderedText || "(empty output)" });
						}
						content.push(...images);

						return {
							content,
							details: {
								mcpServer: entry.config.id,
								mcpTool: item.remote.name,
								truncated: truncation.truncated,
								fullOutputPath: archived?.hostPath,
								visibleOutputPath: archived?.visiblePath,
							},
						};
					},
				});
			}
		}
		return tools;
	}

	function status(): readonly McpServerSnapshot[] {
		return [...entries.values()].map((entry) => ({
			serverId: entry.config.id,
			transport: entry.config.transport,
			status: entry.status,
			toolCount: entry.normalizedTools.length,
			capabilities: entry.config.capabilities,
			readOnlyToolCount: entry.normalizedTools.filter((tool) => tool.readOnlyAllowlisted).length,
			...(entry.error ? { error: entry.error } : {}),
		}));
	}

	async function close(): Promise<void> {
		closed = true;
		for (const entry of entries.values()) {
			while (entry.callWaiters.length > 0) {
				const waiter = entry.callWaiters.shift()!;
				waiter.cleanupAbort?.();
				if (!waiter.settled) {
					waiter.settled = true;
					waiter.reject(new Error(`MCP server ${entry.config.id} 已关闭`));
				}
			}
		}
		await Promise.allSettled(
			[...entries.values()].map(async (entry) => {
				const client = entry.client;
				entry.client = undefined;
				await client?.close();
			}),
		);
	}

	return {
		start,
		getToolsForChannel,
		status,
		close,
	};
}
