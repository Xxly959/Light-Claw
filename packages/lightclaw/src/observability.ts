import { appendManagedAudit, getAuditSqliteSink } from "./audit/storage.js";
import type { ModelAttempt } from "./model-router.js";
import { redactDiagnosticValue } from "./redaction.js";

export interface RunAuditEvent {
	type:
		| "verification_finished"
		| "goal_confirmed"
		| "run_finished"
		| "goal_created"
		| "goal_state_changed"
		| "delivery_failed"
		| "goal_state_invalid"
		| "queue_full"
		| "queue_expired"
		| "model_fallback"
		| "model_attempt"
		| "approval_decided"
		| "approval_maintenance"
		| "recovery_decided"
		| "fault_raised"
		| "prompt_optimization"
		| "memory_guard_triggered";
	modelAttempt?: ModelAttempt;
	channelId: string;
	attemptId?: string;
	verificationStatus?: string;
	completionMethod?: "automatic" | "human" | "self_reported";
	verificationCommandCount?: number;
	messageId?: string;
	goalId?: string;
	cycle?: number;
	durationMs?: number;
	stopReason?: string;
	toolCalls?: number;
	toolErrors?: number;
	inputTokens?: number;
	outputTokens?: number;
	cost?: number;
	usageIncomplete?: boolean;
	detail?: string;
}

export function appendAuditEvent(workspaceDir: string, event: RunAuditEvent): void {
	const ts = new Date().toISOString();
	const redacted = redactDiagnosticValue({ ...event, timestamp: ts }) as Record<string, unknown>;
	appendManagedAudit(workspaceDir, "runs.jsonl", `${JSON.stringify(redacted)}\n`);
	const sink = getAuditSqliteSink(workspaceDir);
	if (sink) {
		sink.insertRunEvent({
			ts,
			type: event.type,
			channelId: typeof redacted.channelId === "string" ? redacted.channelId : event.channelId,
			goalId: typeof redacted.goalId === "string" ? redacted.goalId : undefined,
			attemptId: typeof redacted.attemptId === "string" ? redacted.attemptId : undefined,
			cycle: typeof redacted.cycle === "number" ? redacted.cycle : undefined,
			durationMs: typeof redacted.durationMs === "number" ? redacted.durationMs : undefined,
			stopReason: typeof redacted.stopReason === "string" ? redacted.stopReason : undefined,
			toolCalls: typeof redacted.toolCalls === "number" ? redacted.toolCalls : undefined,
			toolErrors: typeof redacted.toolErrors === "number" ? redacted.toolErrors : undefined,
			inputTokens: typeof redacted.inputTokens === "number" ? redacted.inputTokens : undefined,
			outputTokens: typeof redacted.outputTokens === "number" ? redacted.outputTokens : undefined,
			cost: typeof redacted.cost === "number" ? redacted.cost : undefined,
			detail: typeof redacted.detail === "string" ? redacted.detail : undefined,
		});
	}
}
