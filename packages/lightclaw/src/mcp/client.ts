import type {
	McpCallToolResult,
	McpContentBlock,
	McpInitializeResult,
	McpRequestOptions,
	McpToolDefinition,
	McpTransport,
} from "./types.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_MAX_PAGES = 20;
const DEFAULT_MAX_TOOLS = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export interface McpClientOptions {
	defaultTimeoutMs?: number;
	clientName?: string;
	clientVersion?: string;
}

export class McpClient {
	private serverInfo: McpInitializeResult | undefined;

	constructor(
		private readonly transport: McpTransport,
		private readonly options: McpClientOptions = {},
	) {}

	get isOpen(): boolean {
		return this.transport.isOpen;
	}

	get initializeResult(): McpInitializeResult | undefined {
		return this.serverInfo;
	}

	async connect(timeoutMs?: number): Promise<McpInitializeResult> {
		await this.transport.start();
		const effectiveTimeout = timeoutMs ?? this.options.defaultTimeoutMs;
		const result = await this.transport.request<unknown>(
			"initialize",
			{
				protocolVersion: MCP_PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: {
					name: this.options.clientName ?? "lightclaw",
					version: this.options.clientVersion ?? "0.70.6",
				},
			},
			effectiveTimeout !== undefined ? { timeoutMs: effectiveTimeout } : undefined,
		);

		if (!isRecord(result) || typeof result.protocolVersion !== "string" || !result.protocolVersion.trim()) {
			throw new Error("MCP initialize 响应缺少合法 protocolVersion");
		}
		const initResult = result as unknown as McpInitializeResult;
		this.serverInfo = initResult;
		this.transport.setProtocolVersion?.(initResult.protocolVersion);
		await this.transport.notify("notifications/initialized");
		return initResult;
	}

	async listTools(options?: {
		maxTools?: number;
		maxPages?: number;
		timeoutMs?: number;
	}): Promise<McpToolDefinition[]> {
		const maxTools = options?.maxTools ?? DEFAULT_MAX_TOOLS;
		const maxPages = options?.maxPages ?? DEFAULT_MAX_PAGES;
		const timeoutMs = options?.timeoutMs ?? this.options.defaultTimeoutMs;
		const tools: McpToolDefinition[] = [];
		let cursor: string | undefined;

		for (let page = 0; page < maxPages; page++) {
			const result = await this.transport.request<unknown>(
				"tools/list",
				cursor !== undefined ? { cursor } : {},
				timeoutMs !== undefined ? { timeoutMs } : undefined,
			);
			if (!isRecord(result) || !Array.isArray(result.tools)) {
				throw new Error("MCP tools/list 响应缺少 tools 数组");
			}
			for (const entry of result.tools) {
				if (!isRecord(entry) || typeof entry.name !== "string" || !entry.name.trim()) {
					throw new Error("MCP tools/list 返回非法工具条目");
				}
				tools.push(entry as unknown as McpToolDefinition);
				if (tools.length >= maxTools) return tools.slice(0, maxTools);
			}
			if (typeof result.nextCursor === "string" && result.nextCursor.trim()) {
				cursor = result.nextCursor;
			} else {
				break;
			}
		}

		return tools;
	}

	async callTool(
		name: string,
		args: Record<string, unknown>,
		options?: McpRequestOptions,
	): Promise<McpCallToolResult> {
		const result = await this.transport.request<unknown>(
			"tools/call",
			{ name, arguments: args },
			options ??
				(this.options.defaultTimeoutMs !== undefined ? { timeoutMs: this.options.defaultTimeoutMs } : undefined),
		);
		if (!isRecord(result)) {
			throw new Error(`MCP tools/call(${name}) 响应不是对象`);
		}
		const content: McpContentBlock[] = Array.isArray(result.content)
			? (result.content.filter((item) => isRecord(item) && typeof item.type === "string") as McpContentBlock[])
			: [];
		const structuredContent = isRecord(result.structuredContent) ? result.structuredContent : undefined;
		const isError = result.isError === true;
		return { content, structuredContent, isError };
	}

	async close(): Promise<void> {
		await this.transport.close();
	}
}
