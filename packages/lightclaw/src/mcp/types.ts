import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { TSchema } from "typebox";
import type { ToolCapability } from "../policy/capabilities.js";

export type McpCapability = "mcp:read" | "mcp:write";

export type McpTransportKind = "stdio" | "http";

export interface McpCommonServerConfig {
	readonly id: string;
	readonly enabled: boolean;
	readonly capabilities: readonly McpCapability[];
	readonly allowedTools?: readonly string[];
	readonly readOnlyTools: readonly string[];
	readonly channels?: readonly string[];
	readonly timeoutMs: number;
	readonly maxTools: number;
	readonly maxConcurrentCalls: number;
}

export interface McpStdioServerConfig extends McpCommonServerConfig {
	readonly transport: "stdio";
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd?: string;
	readonly env: Readonly<Record<string, string>>;
}

export interface McpHttpServerConfig extends McpCommonServerConfig {
	readonly transport: "http";
	readonly url: string;
	readonly headers: Readonly<Record<string, string>>;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface JsonRpcErrorObject {
	code: number;
	message: string;
	data?: unknown;
}

export interface JsonRpcRequest {
	jsonrpc: "2.0";
	id: number;
	method: string;
	params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: number | string | null;
	result?: unknown;
	error?: JsonRpcErrorObject;
}

export class McpRpcError extends Error {
	readonly code: number;
	readonly data?: unknown;

	constructor(code: number, message: string, data?: unknown) {
		super(`MCP JSON-RPC error (${code}): ${message}`);
		this.name = "McpRpcError";
		this.code = code;
		this.data = data;
	}
}

export class McpSessionExpiredError extends Error {
	constructor(message = "MCP HTTP session expired or unknown (404)") {
		super(message);
		this.name = "McpSessionExpiredError";
	}
}

export interface McpServerCapabilities {
	tools?: {
		listChanged?: boolean;
	};
}

export interface McpInitializeResult {
	protocolVersion: string;
	capabilities?: McpServerCapabilities;
	serverInfo?: {
		name: string;
		version?: string;
	};
	instructions?: string;
}

export interface McpToolAnnotations {
	title?: string;
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
	openWorldHint?: boolean;
}

export interface McpToolDefinition {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
	annotations?: McpToolAnnotations;
}

export interface McpTextContent {
	type: "text";
	text: string;
}

export interface McpImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export interface McpAudioContent {
	type: "audio";
	data: string;
	mimeType: string;
}

export interface McpResourceContent {
	type: "resource";
	resource: {
		uri: string;
		mimeType?: string;
		text?: string;
		blob?: string;
	};
}

export interface McpResourceLinkContent {
	type: "resource_link";
	uri: string;
	name?: string;
	description?: string;
	mimeType?: string;
}

export type McpContentBlock =
	| McpTextContent
	| McpImageContent
	| McpAudioContent
	| McpResourceContent
	| McpResourceLinkContent;

export interface McpCallToolResult {
	content: McpContentBlock[];
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
}

export interface McpRequestOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface McpTransport {
	readonly isOpen: boolean;
	start(): Promise<void>;
	request<T>(method: string, params?: Record<string, unknown>, options?: McpRequestOptions): Promise<T>;
	notify(method: string, params?: Record<string, unknown>): Promise<void>;
	setProtocolVersion?(version: string): void;
	close(): Promise<void>;
}

export type McpServerStatus = "connected" | "error" | "disabled";

export interface McpServerSnapshot {
	readonly serverId: string;
	readonly transport: McpTransportKind;
	readonly status: McpServerStatus;
	readonly toolCount: number;
	readonly capabilities: readonly McpCapability[];
	readonly readOnlyToolCount: number;
	readonly error?: string;
}

export interface McpToolMeta {
	readonly serverId: string;
	readonly remoteToolName: string;
	readonly transport: McpTransportKind;
	readonly readOnlyAllowlisted: boolean;
}

export interface LightClawMcpAgentTool extends AgentTool<TSchema> {
	readonly capabilities: readonly ToolCapability[];
	readonly approvalReasons: readonly string[];
	readonly mcpMeta: McpToolMeta;
}
