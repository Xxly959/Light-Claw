import { randomUUID } from "node:crypto";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
	type ToolCall,
} from "@mariozechner/pi-ai";
import type { MemoryRetrievalTracker } from "./search.js";

const ABSTENTION_PATTERN =
	/没有记录|未记录|不知道|不清楚|没有找到|未找到|无法确认|没有相关|没有提到|未提及|查不到|不确定|\b(?:unknown|unrecorded|not recorded|no record)\b/i;

export function isAbstentionDraft(message: AssistantMessage): boolean {
	if (message.stopReason !== "stop" || message.content.some((block) => block.type === "toolCall")) {
		return false;
	}
	const text = message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n")
		.trim();
	return text.length > 0 && ABSTENTION_PATTERN.test(text);
}

function buildForcedReadMessage(candidates: readonly string[], draft: AssistantMessage): AssistantMessage {
	const toolCalls: ToolCall[] = candidates.map((path, index) => ({
		type: "toolCall",
		id: `memguard-${randomUUID().slice(0, 8)}-${index + 1}`,
		name: "read",
		arguments: {
			label: "回查检索命中的相关记忆笔记",
			path,
		},
	}));
	return {
		role: "assistant",
		api: draft.api,
		provider: draft.provider,
		model: draft.model,
		content: toolCalls,
		// Preserve the discarded draft's provider usage so token and cost accounting remain lossless.
		usage: structuredClone(draft.usage),
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

export interface AbstentionGuardOptions {
	tracker: MemoryRetrievalTracker;
	enabled: boolean;
	remainingToolBudget: () => number;
	onTriggered?: (forcedReads: readonly string[]) => void;
}

/**
 * Runtime deterministic abstention guard (i11):
 * - Zero-buffering pass-through when no unopened `memory_search` leads exist or guard already fired.
 * - If the model claims a detail is unrecorded without reading candidate notes returned by `memory_search`,
 *   replaces the premature abstention once per run with bounded `read` tool calls while preserving draft usage.
 */
export function withMemoryAbstentionGuard(innerStream: StreamFn, guard: AbstentionGuardOptions): StreamFn {
	return (requestModel, context, options) => {
		const initialLeads = guard.enabled && !guard.tracker.guardFired ? guard.tracker.unopenedLeads(3) : [];
		if (initialLeads.length === 0 || guard.remainingToolBudget() <= 0) {
			return innerStream(requestModel, context, options);
		}

		const outer = createAssistantMessageEventStream();
		void (async () => {
			try {
				const upstream = await Promise.resolve(innerStream(requestModel, context, options));
				const bufferedEvents: AssistantMessageEvent[] = [];
				let terminalMessage: AssistantMessage | undefined;
				for await (const event of upstream) {
					bufferedEvents.push(event);
					if (event.type === "done") terminalMessage = event.message;
					else if (event.type === "error") terminalMessage = event.error;
				}
				if (!terminalMessage) {
					terminalMessage = await upstream.result();
				}

				const budgetRoom = guard.remainingToolBudget();
				const candidates =
					!guard.tracker.guardFired && budgetRoom > 0 && isAbstentionDraft(terminalMessage)
						? guard.tracker.unopenedLeads(Math.min(3, budgetRoom))
						: [];

				if (candidates.length === 0) {
					for (const event of bufferedEvents) outer.push(event);
					outer.end(terminalMessage);
					return;
				}

				guard.tracker.guardFired = true;
				guard.tracker.forcedReads = [...candidates];
				guard.onTriggered?.(candidates);

				const forced = buildForcedReadMessage(candidates, terminalMessage);
				const partial: AssistantMessage = { ...forced, content: [] };
				outer.push({ type: "start", partial: { ...partial } });
				for (const [index, block] of forced.content.entries()) {
					if (block.type !== "toolCall") continue;
					partial.content = [...partial.content, block];
					outer.push({ type: "toolcall_start", contentIndex: index, partial: { ...partial } });
					outer.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: { ...partial } });
				}
				outer.push({ type: "done", reason: "toolUse", message: forced });
				outer.end(forced);
			} catch (error) {
				const fallbackError: AssistantMessage = {
					role: "assistant",
					api: requestModel.api,
					provider: requestModel.provider,
					model: requestModel.id,
					content: [],
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: options?.signal?.aborted ? "aborted" : "error",
					errorMessage: error instanceof Error ? error.message : String(error),
					timestamp: Date.now(),
				};
				outer.push({
					type: "error",
					reason: fallbackError.stopReason === "aborted" ? "aborted" : "error",
					error: fallbackError,
				});
				outer.end(fallbackError);
			}
		})();
		return outer;
	};
}
