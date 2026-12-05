import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { AssistantMessage } from "@mariozechner/pi-ai";
import { diagnosticText } from "./redaction.js";
import type { ChatContext } from "./transport.js";

const IMAGE_MIME_TYPES: Record<string, string> = {
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	png: "image/png",
	gif: "image/gif",
	webp: "image/webp",
};

export function getImageMimeType(filename: string): string | undefined {
	return IMAGE_MIME_TYPES[filename.toLowerCase().split(".").pop() || ""];
}

/** Sniff actual raster image MIME type from magic bytes (PNG/JPEG/GIF/WebP). */
export function detectImageMimeType(bytes: Uint8Array): string | undefined {
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return "image/png";
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	if (
		bytes.length >= 6 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38 &&
		(bytes[4] === 0x37 || bytes[4] === 0x39) &&
		bytes[5] === 0x61
	) {
		return "image/gif";
	}
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return "image/webp";
	}
	return undefined;
}

export function extractToolResultText(result: unknown): string {
	if (typeof result === "string") {
		return result;
	}

	if (
		result &&
		typeof result === "object" &&
		"content" in result &&
		Array.isArray((result as { content: unknown }).content)
	) {
		const content = (result as { content: Array<{ type: string; text?: string }> }).content;
		const textParts: string[] = [];
		for (const part of content) {
			if (part.type === "text" && part.text) {
				textParts.push(part.text);
			}
		}
		if (textParts.length > 0) {
			return textParts.join("\n");
		}
	}

	return JSON.stringify(result);
}

export function formatToolArguments(_toolName: string, args: Record<string, unknown> | undefined): string {
	if (!args || typeof args !== "object") return "";
	const lines: string[] = [];

	for (const [key, value] of Object.entries(args)) {
		if (key === "label") continue;

		if (key === "path" && typeof value === "string") {
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			if (offset !== undefined && limit !== undefined) {
				lines.push(`${value}:${offset}-${offset + limit}`);
			} else {
				lines.push(value);
			}
			continue;
		}

		if (key === "offset" || key === "limit") continue;

		if (typeof value === "string") {
			lines.push(value);
		} else {
			lines.push(JSON.stringify(value));
		}
	}

	return lines.join("\n");
}

export function splitPlatformMessage(text: string, limit: number): string[] {
	if (text.length <= limit) return [text];
	const parts: string[] = [];
	let remaining = text;
	let partNum = 1;
	while (remaining.length > 0) {
		const chunk = remaining.substring(0, limit - 50);
		remaining = remaining.substring(limit - 50);
		const suffix = remaining.length > 0 ? `\n_(continued ${partNum}...)_` : "";
		parts.push(chunk + suffix);
		partNum++;
	}
	return parts;
}

export interface RunMessageQueue {
	enqueue(fn: () => Promise<void>, errorContext: string): void;
	enqueueMessage(text: string, target: "main" | "thread", errorContext: string, doLog?: boolean): void;
	drain(): Promise<void>;
}

export function createRunMessageQueue(
	ctx: ChatContext,
	messageLengthLimit: number,
	onWarning: (message: string, details?: string) => void,
): RunMessageQueue {
	let chain = Promise.resolve();
	return {
		enqueue(fn: () => Promise<void>, errorContext: string): void {
			chain = chain.then(async () => {
				try {
					await fn();
				} catch (err) {
					const errMsg = err instanceof Error ? err.message : String(err);
					onWarning(`Chat API error (${errorContext})`, errMsg);
					try {
						await ctx.respondInThread(`_Error: ${diagnosticText(errMsg)}_`);
					} catch {
						// Ignore secondary thread notification error
					}
				}
			});
		},
		enqueueMessage(text: string, target: "main" | "thread", errorContext: string, doLog = true): void {
			const parts = splitPlatformMessage(text, messageLengthLimit);
			for (const part of parts) {
				this.enqueue(
					() => (target === "main" ? ctx.respond(part, doLog) : ctx.respondInThread(part)),
					errorContext,
				);
			}
		},
		drain(): Promise<void> {
			return chain;
		},
	};
}

function isAssistantMessage(message: AgentMessage): message is AssistantMessage {
	return message.role === "assistant";
}

export function computeLastContextTokens(messages: readonly AgentMessage[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const candidate = messages[i];
		if (isAssistantMessage(candidate) && candidate.stopReason !== "aborted" && candidate.usage) {
			return candidate.usage.input + candidate.usage.output + candidate.usage.cacheRead + candidate.usage.cacheWrite;
		}
	}
	return 0;
}
