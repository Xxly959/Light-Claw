import { CriticalAuditError } from "./audit/storage.js";
import type { LightClawConfig } from "./config.js";
import { featureEnabled } from "./features.js";
import type { GoalStore } from "./goals/store.js";
import { appendAuditEvent as writeAuditEvent } from "./observability.js";
import {
	createPromptRewriter,
	describePromptFailure,
	type PromptDraftStore,
	type PromptEntryStore,
	type PromptRewriter,
} from "./prompt-input.js";
import type { PromptRewriteResult } from "./prompt-rewrite.js";
import { withTimeout } from "./timeouts.js";
import type { ChatEvent, ChatTransport } from "./transport.js";

export interface PromptWorkflowDependencies {
	config: LightClawConfig;
	workingDir: string;
	promptEntries: PromptEntryStore;
	promptDrafts: PromptDraftStore;
	promptRuns: Map<string, { controller: AbortController; user: string }>;
	promptRewriter?: PromptRewriter;
	isStopping(): boolean;
	isChannelRunning(channelId: string): boolean;
	goalStore(channelId: string): GoalStore;
	deliver(channelId: string, phase: string, operation: () => Promise<unknown>): Promise<boolean>;
}

export type PromptWorkflowOutcome =
	| { kind: "completed" }
	| { kind: "continue"; event: ChatEvent; fromPromptForm: boolean };

export async function handlePromptWorkflow(
	event: ChatEvent,
	transport: ChatTransport,
	deps: PromptWorkflowDependencies,
): Promise<PromptWorkflowOutcome> {
	const { config, workingDir, promptEntries, promptDrafts, promptRuns, deliver } = deps;

	if (
		transport.kind === "feishu" &&
		/^(?:任务入口|\/prompt-entry)$/.test(event.text.trim()) &&
		!event.promptSubmission &&
		!event.promptConfirmation &&
		!event.promptEntry
	) {
		try {
			if (
				event.origin !== "platform" ||
				!event.user ||
				!featureEnabled(config, "optimization") ||
				!transport.postPromptEntryCard
			)
				throw new Error("当前入口不支持任务卡片");
			const entry = promptEntries.create(event);
			writeAuditEvent(workingDir, {
				type: "prompt_optimization",
				channelId: event.channel,
				detail: JSON.stringify({ phase: "entry_requested", id: entry.id, actor: event.user }),
			});
			if (!entry.messageId)
				await deliver(event.channel, "prompt-entry", async () => {
					const messageId = await transport.postPromptEntryCard!(event.channel, entry.id);
					promptEntries.bind(entry.id, messageId);
				});
		} catch (error) {
			if (error instanceof CriticalAuditError) throw error;
			await deliver(event.channel, "prompt-entry-error", () =>
				transport.postMessage(event.channel, describePromptFailure(error).message),
			);
		}
		return { kind: "completed" };
	}

	if (
		transport.kind === "feishu" &&
		(event.promptEntry || /^\/prompt(?:\s|$)/.test(event.text.trim())) &&
		!event.promptSubmission &&
		!event.promptConfirmation
	) {
		try {
			if (
				event.origin !== "platform" ||
				transport.kind !== "feishu" ||
				!featureEnabled(config, "optimization") ||
				!transport.postPromptComposerCard
			)
				throw new Error("当前入口不支持提示词表单");
			if (event.promptEntry) {
				promptEntries.assertBound(event.promptEntry.id, event.channel, event.promptEntry.messageId);
				writeAuditEvent(workingDir, {
					type: "prompt_optimization",
					channelId: event.channel,
					detail: JSON.stringify({ phase: "entry_opened", id: event.promptEntry.id, actor: event.user }),
				});
			}
			const initialInput = event.promptEntry ? "" : event.text.trim().slice("/prompt".length).trimStart();
			const draft = promptDrafts.create({ ...event, text: initialInput });
			if (!draft.messageId) {
				const sent = await deliver(event.channel, "prompt-form", async () => {
					const messageId = await transport.postPromptComposerCard!(event.channel, draft.id, initialInput);
					promptDrafts.bindCard(draft.id, messageId);
				});
				if (!sent) return { kind: "completed" };
			}
		} catch (error) {
			if (error instanceof CriticalAuditError) throw error;
			await deliver(event.channel, "prompt-form-error", () =>
				transport.postMessage(event.channel, describePromptFailure(error).message),
			);
		}
		return { kind: "completed" };
	}

	const fromPromptForm = event.promptSubmission !== undefined || event.promptConfirmation !== undefined;
	const promptAction = event.promptSubmission ?? event.promptConfirmation;
	if (!promptAction) {
		return { kind: "continue", event, fromPromptForm: false };
	}

	const action = promptAction;
	const confirming = event.promptConfirmation !== undefined;
	let claimed = false;
	let consumed = false;
	const controller = new AbortController();
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let rewriteTimedOut = false;
	try {
		if (event.origin !== "platform" || transport.kind !== "feishu" || !featureEnabled(config, "optimization"))
			throw new Error("提示词表单不可用");
		if (deps.isChannelRunning(event.channel) || promptRuns.has(event.channel))
			throw new Error("频道正在运行，请结束后重新打开 /prompt");
		if (deps.goalStore(event.channel).get()?.status === "active")
			throw new Error("请先暂停当前长期目标，再提交独立提示词");
		if (!confirming && event.promptSubmission?.optimize && !transport.showPromptPreviewCard)
			throw new Error("当前入口不支持提示词表单");
		const draft = confirming
			? promptDrafts.confirm(action.draftId, event.user, event.channel, action.messageId, action.input)
			: promptDrafts.claim(
					action.draftId,
					event.user,
					event.channel,
					action.messageId,
					action.input,
					event.promptSubmission!.optimize,
				);
		claimed = true;
		writeAuditEvent(workingDir, {
			type: "prompt_optimization",
			channelId: event.channel,
			detail: JSON.stringify({
				phase: confirming ? "confirmed" : "submitted",
				id: draft.id,
				actor: event.user,
				optimize: draft.optimize,
			}),
		});
		promptRuns.set(event.channel, { controller, user: event.user });
		if (transport.closePromptComposerCard)
			await deliver(event.channel, "prompt-form-close", () =>
				transport.closePromptComposerCard!(event.channel, action.messageId, "submitted"),
			);
		controller.signal.throwIfAborted();
		let effectiveInput = confirming ? action.input : draft.input;
		let rewriteDetails: PromptRewriteResult | undefined;
		if (draft.optimize && !confirming) {
			const timeoutMs = config.modelAttemptTimeoutMs ?? 120000;
			deadline = setTimeout(() => {
				rewriteTimedOut = true;
				controller.abort();
			}, timeoutMs);
			const rewrite =
				deps.promptRewriter ??
				createPromptRewriter(config, {
					onUsage: (step, model, usage) =>
						writeAuditEvent(workingDir, {
							type: "prompt_optimization",
							channelId: event.channel,
							detail: JSON.stringify({
								id: draft.id,
								step,
								provider: model.provider,
								model: model.id,
								usage,
							}),
						}),
				});
			rewriteDetails = await withTimeout(() => rewrite(draft.input, controller.signal), timeoutMs, "prompt rewrite");
			effectiveInput = rewriteDetails.prompt;
			controller.signal.throwIfAborted();
		}
		if (deps.isStopping()) throw new Error("停止期间不执行提示词");
		if (draft.optimize && !confirming) {
			promptDrafts.preview(draft.id, effectiveInput, rewriteDetails);
			const shown = await deliver(event.channel, "prompt-preview", () =>
				transport.showPromptPreviewCard!(
					event.channel,
					action.messageId,
					draft.id,
					effectiveInput,
					draft.input,
					rewriteDetails,
				),
			);
			if (!shown) throw new Error("提示词预览未确认送达");
			controller.signal.throwIfAborted();
			writeAuditEvent(workingDir, {
				type: "prompt_optimization",
				channelId: event.channel,
				detail: JSON.stringify({ phase: "preview", id: draft.id, effectiveChars: effectiveInput.length }),
			});
			return { kind: "completed" }; // Preview is UI/control state, never an Agent turn.
		}
		promptDrafts.consume(draft.id, effectiveInput);
		consumed = true;
		writeAuditEvent(workingDir, {
			type: "prompt_optimization",
			channelId: event.channel,
			detail: JSON.stringify({
				phase: "consumed",
				id: draft.id,
				optimize: draft.optimize,
				originalChars: draft.input.length,
				effectiveChars: effectiveInput.length,
			}),
		});
		return {
			kind: "continue",
			event: { ...event, text: effectiveInput, promptSubmission: undefined, promptConfirmation: undefined },
			fromPromptForm,
		};
	} catch (error) {
		if (error instanceof CriticalAuditError) throw error;
		const failure = describePromptFailure(error, {
			timedOut: rewriteTimedOut,
			cancelled: controller.signal.aborted,
		});
		if (claimed && !consumed) promptDrafts.fail(action.draftId, failure.code);
		writeAuditEvent(workingDir, {
			type: "prompt_optimization",
			channelId: event.channel,
			detail: JSON.stringify({ phase: "failed", id: action.draftId, failureCode: failure.code }),
		});
		if (claimed && transport.closePromptComposerCard)
			await deliver(event.channel, "prompt-form-failed", () =>
				transport.closePromptComposerCard!(event.channel, action.messageId, "failed", failure.message),
			);
		await deliver(event.channel, "prompt-submission-failed", () =>
			transport.postMessage(
				event.channel,
				`提示词未执行：${failure.message} 请点击任务入口的“输入任务”重新打开表单。`,
			),
		);
		return { kind: "completed" };
	} finally {
		controller.abort();
		clearTimeout(deadline);
		if (promptRuns.get(event.channel)?.controller === controller) promptRuns.delete(event.channel);
	}
}
