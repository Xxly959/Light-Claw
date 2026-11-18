import type { GoalState } from "./goals/types.js";
import { fitPlatformText } from "./platform-text.js";
import type { ApprovalTicket } from "./policy/approvals.js";
import type { PromptRewriteResult } from "./prompt-rewrite.js";
import { boundedRedactedText, diagnosticText } from "./redaction.js";

export type FeishuHeaderTemplate =
	| "blue"
	| "wathet"
	| "turquoise"
	| "green"
	| "yellow"
	| "orange"
	| "red"
	| "carmine"
	| "violet"
	| "purple"
	| "indigo"
	| "grey";

export type FeishuTagColor = "neutral" | "blue" | "turquoise" | "wathet" | "green" | "orange" | "red" | "indigo";

export type RunCardPhase = "running" | "completed" | "awaiting_confirmation" | "approval_required" | "paused" | "error";

export interface RunToolTraceItem {
	id: string;
	toolName: string;
	label?: string;
	status: "running" | "ok" | "error" | "blocked";
	durationMs?: number;
	detail?: string;
}

export interface RunApprovalItem {
	ticketId: string;
	toolName: string;
	summary: string;
	reason: string;
	expiresAt?: string;
}

export interface RunGoalActionView {
	goalId: string;
	objective: string;
	status: GoalState["status"];
	cycle: number;
	maxCycles?: number;
	attemptId?: string;
	pauseReason?: string;
}

export interface RunUsageFooter {
	durationMs?: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalCost: number;
	contextTokens?: number;
	contextWindow?: number;
}

export interface RunCardView {
	phase: RunCardPhase;
	title?: string;
	subtitle?: string;
	answerText: string;
	statusHint?: string;
	errorDetail?: string;
	tools: readonly RunToolTraceItem[];
	approvals: readonly RunApprovalItem[];
	goal?: RunGoalActionView;
	usage?: RunUsageFooter;
}

export interface FeishuCardV2 {
	schema: "2.0";
	config: {
		enable_forward: boolean;
		width_mode?: "default" | "fill";
	};
	header: {
		title: { tag: "plain_text"; content: string };
		subtitle?: { tag: "plain_text"; content: string };
		template: FeishuHeaderTemplate;
		text_tag_list?: Array<{
			tag: "text_tag";
			text: { tag: "plain_text"; content: string };
			color: FeishuTagColor;
		}>;
	};
	body: {
		elements: Record<string, unknown>[];
	};
}

const MAX_DISPLAYED_TOOLS = 20;

function formatCompactCount(count: number): string {
	if (count < 1_000) return String(count);
	if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
	return `${(count / 1_000_000).toFixed(2)}M`;
}

export function formatRunUsageLine(usage: RunUsageFooter): string {
	const totalInput = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
	const parts: string[] = [];
	if (usage.durationMs !== undefined && usage.durationMs >= 0) {
		parts.push(`耗时 ${(usage.durationMs / 1000).toFixed(1)}s`);
	}
	if (totalInput > 0 || usage.outputTokens > 0) {
		const cachePercent = totalInput > 0 ? Math.round((usage.cacheReadTokens / totalInput) * 100) : 0;
		const cacheNote = usage.cacheReadTokens > 0 ? ` (缓存命中 ${cachePercent}%)` : "";
		parts.push(`输入 ${formatCompactCount(totalInput)}${cacheNote} · 输出 ${formatCompactCount(usage.outputTokens)}`);
	}
	if (usage.contextTokens && usage.contextWindow) {
		const pct = ((usage.contextTokens / usage.contextWindow) * 100).toFixed(1);
		parts.push(`上下文 ${pct}%`);
	}
	if (usage.totalCost > 0) {
		parts.push(`费用 $${usage.totalCost.toFixed(4)}`);
	}
	return parts.join(" · ");
}

function buildActionColumns(
	buttons: Array<{
		text: string;
		type: "primary" | "default" | "danger";
		value: Record<string, unknown>;
	}>,
): Record<string, unknown> {
	return {
		tag: "column_set",
		flex_mode: "none",
		horizontal_spacing: "8px",
		columns: buttons.map((btn) => ({
			tag: "column",
			width: "auto",
			elements: [
				{
					tag: "button",
					type: btn.type,
					text: { tag: "plain_text", content: btn.text },
					behaviors: [{ type: "callback", value: btn.value }],
				},
			],
		})),
	};
}

function phaseAppearance(phase: RunCardPhase): {
	defaultTitle: string;
	template: FeishuHeaderTemplate;
	tagText: string;
	tagColor: FeishuTagColor;
} {
	switch (phase) {
		case "running":
			return { defaultTitle: "LightClaw 执行中", template: "blue", tagText: "执行中", tagColor: "blue" };
		case "completed":
			return { defaultTitle: "LightClaw 已完成", template: "green", tagText: "已完成", tagColor: "green" };
		case "awaiting_confirmation":
			return {
				defaultTitle: "等待创建者确认完成",
				template: "orange",
				tagText: "待确认",
				tagColor: "orange",
			};
		case "approval_required":
			return { defaultTitle: "操作需要人工审批", template: "orange", tagText: "需审批", tagColor: "orange" };
		case "paused":
			return { defaultTitle: "长期目标已暂停", template: "grey", tagText: "已暂停", tagColor: "neutral" };
		case "error":
			return { defaultTitle: "执行未完成", template: "red", tagText: "异常", tagColor: "red" };
	}
}

function formatToolTraceMarkdown(tools: readonly RunToolTraceItem[]): string {
	const omitted = Math.max(0, tools.length - MAX_DISPLAYED_TOOLS);
	const visible = omitted > 0 ? tools.slice(-MAX_DISPLAYED_TOOLS) : tools;
	const lines: string[] = [];
	if (omitted > 0) {
		lines.push(`<font color='grey'>已折叠更早的 ${omitted} 次工具调用</font>`);
	}
	for (const item of visible) {
		const badge =
			item.status === "running"
				? "[运行中]"
				: item.status === "ok"
					? "[成功]"
					: item.status === "blocked"
						? "[待审/拦截]"
						: "[失败]";
		const name = boundedRedactedText(item.toolName, 64);
		const label = item.label && item.label !== item.toolName ? ` · ${boundedRedactedText(item.label, 96)}` : "";
		const timing = item.durationMs !== undefined ? ` (${(item.durationMs / 1000).toFixed(1)}s)` : "";
		let line = `- **${badge}** \`${name}\`${label}${timing}`;
		if (item.detail && (item.status === "error" || item.status === "blocked")) {
			const cleanDetail = diagnosticText(item.detail).replace(/\s+/g, " ").slice(0, 180);
			if (cleanDetail) line += `\n  <font color='grey'>${cleanDetail}</font>`;
		}
		lines.push(line);
	}
	return lines.join("\n");
}

export function buildRunCard(view: RunCardView): FeishuCardV2 {
	const appearance = phaseAppearance(view.phase);
	const tags: NonNullable<FeishuCardV2["header"]["text_tag_list"]> = [
		{
			tag: "text_tag",
			text: { tag: "plain_text", content: appearance.tagText },
			color: appearance.tagColor,
		},
	];
	if (view.tools.length > 0) {
		const errorCount = view.tools.filter((t) => t.status === "error" || t.status === "blocked").length;
		tags.push({
			tag: "text_tag",
			text: {
				tag: "plain_text",
				content: errorCount > 0 ? `工具 ${view.tools.length} (异常 ${errorCount})` : `工具 ${view.tools.length}`,
			},
			color: errorCount > 0 ? "orange" : "wathet",
		});
	}
	if (view.goal) {
		const cycleLabel = view.goal.maxCycles
			? `第 ${view.goal.cycle}/${view.goal.maxCycles} 轮`
			: `第 ${view.goal.cycle} 轮`;
		tags.push({
			tag: "text_tag",
			text: { tag: "plain_text", content: cycleLabel },
			color: "indigo",
		});
	}

	const elements: Record<string, unknown>[] = [];
	const trimmedAnswer = view.answerText.trim();
	const bodyMarkdown = trimmedAnswer
		? view.phase === "running" && view.statusHint
			? `${trimmedAnswer}\n\n<font color='grey'>${boundedRedactedText(view.statusHint, 160)}</font>`
			: trimmedAnswer
		: `<font color='grey'>${boundedRedactedText(view.statusHint || "正在思考并准备执行...", 240)}</font>`;

	elements.push({
		tag: "markdown",
		content: fitPlatformText(bodyMarkdown, "feishu"),
	});

	if (view.errorDetail?.trim() && view.errorDetail.trim() !== trimmedAnswer) {
		elements.push({
			tag: "collapsible_panel",
			expanded: false,
			header: {
				title: { tag: "plain_text", content: "查看错误诊断详情" },
			},
			border: { color: "grey", corner_radius: "6px" },
			vertical_spacing: "6px",
			padding: "8px 12px 8px 12px",
			elements: [
				{
					tag: "markdown",
					content: `\`\`\`text\n${diagnosticText(view.errorDetail).slice(0, 1500)}\n\`\`\``,
				},
			],
		});
	}

	if (view.tools.length > 0) {
		const errorCount = view.tools.filter((t) => t.status === "error").length;
		const panelTitle =
			errorCount > 0
				? `工具调用轨迹（共 ${view.tools.length} 步，失败 ${errorCount} 步）`
				: `工具调用轨迹（共 ${view.tools.length} 步）`;
		elements.push({
			tag: "collapsible_panel",
			expanded: view.phase === "running" && !trimmedAnswer,
			header: {
				title: { tag: "plain_text", content: panelTitle },
			},
			border: { color: "grey", corner_radius: "6px" },
			vertical_spacing: "6px",
			padding: "8px 12px 8px 12px",
			elements: [
				{
					tag: "markdown",
					content: fitPlatformText(formatToolTraceMarkdown(view.tools), "feishu"),
				},
			],
		});
	}

	if (view.approvals.length > 0) {
		elements.push({ tag: "hr" });
		for (const item of view.approvals.slice(-3)) {
			elements.push({
				tag: "markdown",
				content: [
					`**待审批操作** · \`${boundedRedactedText(item.toolName, 64)}\``,
					`摘要：${boundedRedactedText(item.summary, 240)}`,
					`原因：${boundedRedactedText(item.reason, 240)}`,
					`<font color='grey'>票据：${item.ticketId}（也可发送 /approve ${item.ticketId}）</font>`,
				].join("\n"),
			});
			elements.push(
				buildActionColumns([
					{
						text: "批准并继续",
						type: "primary",
						value: { action: "approval_decide", decision: "approve", ticketId: item.ticketId },
					},
					{
						text: "拒绝该操作",
						type: "danger",
						value: { action: "approval_decide", decision: "deny", ticketId: item.ticketId },
					},
				]),
			);
		}
	}

	const controlButtons: Array<{
		text: string;
		type: "primary" | "default" | "danger";
		value: Record<string, unknown>;
	}> = [];
	if (view.phase === "running") {
		controlButtons.push({
			text: "停止执行",
			type: "danger",
			value: { action: "run_stop" },
		});
		if (view.goal?.status === "active") {
			controlButtons.push({
				text: "暂停目标",
				type: "default",
				value: { action: "goal_control", command: "pause", goalId: view.goal.goalId },
			});
		}
	} else if (view.goal?.status === "awaiting_confirmation") {
		if (view.goal.attemptId) {
			controlButtons.push({
				text: "确认完成",
				type: "primary",
				value: {
					action: "goal_control",
					command: "confirm",
					goalId: view.goal.goalId,
					attemptId: view.goal.attemptId,
				},
			});
		}
		controlButtons.push(
			{
				text: "继续推进",
				type: "default",
				value: { action: "goal_control", command: "resume", goalId: view.goal.goalId },
			},
			{
				text: "取消目标",
				type: "danger",
				value: { action: "goal_control", command: "cancel", goalId: view.goal.goalId },
			},
		);
	} else if (view.goal?.status === "paused") {
		controlButtons.push(
			{
				text: "继续推进",
				type: "primary",
				value: { action: "goal_control", command: "resume", goalId: view.goal.goalId },
			},
			{
				text: "取消目标",
				type: "danger",
				value: { action: "goal_control", command: "cancel", goalId: view.goal.goalId },
			},
		);
	}

	if (controlButtons.length > 0) {
		if (view.approvals.length === 0) elements.push({ tag: "hr" });
		elements.push(buildActionColumns(controlButtons));
	}

	if (view.usage) {
		const usageLine = formatRunUsageLine(view.usage);
		if (usageLine) {
			elements.push({ tag: "hr" });
			elements.push({
				tag: "markdown",
				content: `<font color='grey'>${usageLine}</font>`,
			});
		}
	}

	return {
		schema: "2.0",
		config: { enable_forward: false, width_mode: "fill" },
		header: {
			title: { tag: "plain_text", content: boundedRedactedText(view.title || appearance.defaultTitle, 80) },
			...(view.subtitle
				? { subtitle: { tag: "plain_text", content: boundedRedactedText(view.subtitle, 100) } }
				: {}),
			template: appearance.template,
			text_tag_list: tags,
		},
		body: { elements },
	};
}

export function buildGoalStatusCard(goal: GoalState | undefined, message?: string): FeishuCardV2 {
	if (!goal) {
		return {
			schema: "2.0",
			config: { enable_forward: false },
			header: {
				title: { tag: "plain_text", content: "长期目标状态" },
				template: "wathet",
				text_tag_list: [{ tag: "text_tag", text: { tag: "plain_text", content: "空闲" }, color: "neutral" }],
			},
			body: {
				elements: [
					{
						tag: "markdown",
						content: message || "当前没有长期目标。发送 `/goal <目标描述>` 创建一个新目标。",
					},
				],
			},
		};
	}

	const statusMeta: Record<
		GoalState["status"],
		{ label: string; template: FeishuHeaderTemplate; color: FeishuTagColor }
	> = {
		active: { label: "进行中", template: "blue", color: "blue" },
		paused: { label: "已暂停", template: "grey", color: "neutral" },
		awaiting_confirmation: { label: "待确认", template: "orange", color: "orange" },
		completed: { label: "已完成", template: "green", color: "green" },
		cancelled: { label: "已取消", template: "red", color: "red" },
	};
	const meta = statusMeta[goal.status];
	const latestReport = goal.verificationHistory.at(-1);
	const lines: string[] = [];
	if (message && !message.startsWith("目标 ID：")) {
		lines.push(message, "");
	}
	lines.push(
		`**目标**：${boundedRedactedText(goal.objective, 500)}`,
		`**验收模式**：\`${goal.acceptance.mode}\` · **轮次**：\`${goal.cycle}\` · **完成方式**：\`${goal.completion?.method ?? "尚未完成"}\``,
		`**最近进展**：${boundedRedactedText(goal.lastProgress ?? "暂无", 400)}`,
	);
	if (goal.pauseReason) {
		lines.push(`**暂停原因**：${boundedRedactedText(goal.pauseReason, 300)}`);
	}
	if (goal.usage) {
		lines.push(
			`**累计用量**：输入 \`${formatCompactCount(goal.usage.inputTokens)}\` (缓存 \`${formatCompactCount(goal.usage.cacheReadTokens)}\`) · 输出 \`${formatCompactCount(goal.usage.outputTokens)}\` · 累计成本 \`$${goal.usage.totalCost.toFixed(4)}\``,
		);
	}
	if (goal.evidence.length > 0) {
		lines.push(`**最近证据**：\`${boundedRedactedText(goal.evidence.at(-1) ?? "", 240)}\``);
	}
	if (latestReport) {
		lines.push(`**最近核验**：\`${latestReport.status}\` (申请 \`${latestReport.attemptId}\`)`);
		for (const check of latestReport.checks.slice(0, 8)) {
			lines.push(`- \`${check.checkId}\`: **${check.status}** (\`${check.reasonCode}\`)`);
		}
		if (goal.status === "awaiting_confirmation") {
			lines.push(
				`**待确认摘要**：${boundedRedactedText(latestReport.summary, 300)}`,
				`<font color='grey'>确认命令：/goal confirm ${goal.id} ${latestReport.attemptId}</font>`,
			);
		}
	}

	const elements: Record<string, unknown>[] = [
		{
			tag: "markdown",
			content: fitPlatformText(lines.join("\n"), "feishu"),
		},
	];

	if (goal.status === "awaiting_confirmation" && latestReport && latestReport.snapshots.length > 0) {
		elements.push({
			tag: "collapsible_panel",
			expanded: false,
			header: {
				title: { tag: "plain_text", content: `交付物快照证据（${latestReport.snapshots.length} 项）` },
			},
			border: { color: "grey", corner_radius: "6px" },
			padding: "8px 12px 8px 12px",
			elements: [
				{
					tag: "markdown",
					content: latestReport.snapshots
						.slice(0, 10)
						.map((s) => `- \`${s.path}\` · \`${s.bytes} B\` · sha256 \`${s.sha256.slice(0, 16)}...\``)
						.join("\n"),
				},
			],
		});
	}

	const buttons: Array<{
		text: string;
		type: "primary" | "default" | "danger";
		value: Record<string, unknown>;
	}> = [];
	if (goal.status === "awaiting_confirmation" && latestReport) {
		buttons.push(
			{
				text: "确认完成",
				type: "primary",
				value: { action: "goal_control", command: "confirm", goalId: goal.id, attemptId: latestReport.attemptId },
			},
			{
				text: "继续推进",
				type: "default",
				value: { action: "goal_control", command: "resume", goalId: goal.id },
			},
			{
				text: "取消目标",
				type: "danger",
				value: { action: "goal_control", command: "cancel", goalId: goal.id },
			},
		);
	} else if (goal.status === "active") {
		buttons.push(
			{
				text: "暂停目标",
				type: "default",
				value: { action: "goal_control", command: "pause", goalId: goal.id },
			},
			{
				text: "取消目标",
				type: "danger",
				value: { action: "goal_control", command: "cancel", goalId: goal.id },
			},
		);
	} else if (goal.status === "paused") {
		buttons.push(
			{
				text: "继续推进",
				type: "primary",
				value: { action: "goal_control", command: "resume", goalId: goal.id },
			},
			{
				text: "取消目标",
				type: "danger",
				value: { action: "goal_control", command: "cancel", goalId: goal.id },
			},
		);
	}

	if (buttons.length > 0) {
		elements.push({ tag: "hr" });
		elements.push(buildActionColumns(buttons));
	}

	return {
		schema: "2.0",
		config: { enable_forward: false, width_mode: "fill" },
		header: {
			title: { tag: "plain_text", content: "长期目标状态" },
			subtitle: { tag: "plain_text", content: `ID: ${goal.id}` },
			template: meta.template,
			text_tag_list: [{ tag: "text_tag", text: { tag: "plain_text", content: meta.label }, color: meta.color }],
		},
		body: { elements },
	};
}

export function buildApprovalListCard(tickets: readonly ApprovalTicket[], summaryText: string): FeishuCardV2 {
	const pending = tickets.filter((t) => t.status === "pending" && Date.parse(t.expiresAt) > Date.now());
	const elements: Record<string, unknown>[] = [
		{
			tag: "markdown",
			content: fitPlatformText(summaryText, "feishu"),
		},
	];
	for (const ticket of pending.slice(0, 5)) {
		elements.push({ tag: "hr" });
		elements.push({
			tag: "markdown",
			content: `**\`${boundedRedactedText(ticket.toolName, 64)}\`** · ${boundedRedactedText(ticket.summary, 200)}\n<font color='grey'>原因：${boundedRedactedText(ticket.reason, 200)} · 票据 ${ticket.id}</font>`,
		});
		elements.push(
			buildActionColumns([
				{
					text: "批准并继续",
					type: "primary",
					value: { action: "approval_decide", decision: "approve", ticketId: ticket.id },
				},
				{
					text: "拒绝该操作",
					type: "danger",
					value: { action: "approval_decide", decision: "deny", ticketId: ticket.id },
				},
			]),
		);
	}
	return {
		schema: "2.0",
		config: { enable_forward: false, width_mode: "fill" },
		header: {
			title: { tag: "plain_text", content: "操作审批中心" },
			template: pending.length > 0 ? "orange" : "wathet",
			text_tag_list: [
				{
					tag: "text_tag",
					text: { tag: "plain_text", content: pending.length > 0 ? `待处理 ${pending.length}` : "无待审" },
					color: pending.length > 0 ? "orange" : "neutral",
				},
			],
		},
		body: { elements },
	};
}

export function buildPromptEntryCard(entryId: string): FeishuCardV2 {
	if (!/^[a-f0-9]{64}$/.test(entryId)) throw new Error("非法任务入口ID");
	return {
		schema: "2.0",
		config: { enable_forward: false },
		header: {
			title: { tag: "plain_text", content: "LightClaw 任务入口" },
			template: "indigo",
			text_tag_list: [{ tag: "text_tag", text: { tag: "plain_text", content: "可置顶复用" }, color: "indigo" }],
		},
		body: {
			elements: [
				{
					tag: "markdown",
					content:
						"可将此卡片置顶。每次点击“输入任务”打开一张属于你的新表单，再选择原文发送或优化后发送。打开表单不调用模型；表单内容仍发到本群，其他成员可见。",
				},
				{
					tag: "button",
					type: "primary",
					text: { tag: "plain_text", content: "输入任务" },
					behaviors: [{ type: "callback", value: { action: "prompt_open", entryId } }],
				},
			],
		},
	};
}

export function buildPromptComposerCard(draftId: string, initialInput: string): FeishuCardV2 {
	if (!/^[a-f0-9]{64}$/.test(draftId) || initialInput.length > 1000) throw new Error("非法提示词表单");
	const button = (optimize: boolean) => ({
		tag: "button",
		name: optimize ? "rewrite_preview" : "direct_send",
		type: optimize ? "default" : "primary",
		text: { tag: "plain_text", content: optimize ? "优化并预览" : "原文发送" },
		form_action_type: "submit",
		behaviors: [{ type: "callback", value: { action: "prompt_submit", draftId, optimize } }],
	});
	return {
		schema: "2.0",
		config: { enable_forward: false },
		header: {
			title: { tag: "plain_text", content: "输入提示词" },
			template: "blue",
			text_tag_list: [{ tag: "text_tag", text: { tag: "plain_text", content: "单次有效" }, color: "blue" }],
		},
		body: {
			elements: [
				{
					tag: "markdown",
					content:
						"原文发送：直接执行你的输入。优化并预览：只改写并展示可编辑结果，修改后点击“确认发送”才执行。原文和改写过程不进入Agent会话上下文；仅最终确认文本进入。每张表单仅提交一次；新任务或切换发送方式请从任务入口重新打开。仅创建者可提交，有效期30分钟。",
				},
				{
					tag: "form",
					name: "prompt_form",
					elements: [
						{
							tag: "input",
							name: "prompt_input",
							input_type: "multiline_text",
							required: true,
							max_length: 1000,
							default_value: initialInput,
							placeholder: { tag: "plain_text", content: "请输入提示词（最多1000字符）" },
						},
						button(false),
						button(true),
					],
				},
			],
		},
	};
}

export function buildPromptPreviewCard(
	draftId: string,
	input: string,
	originalInput?: string,
	details?: PromptRewriteResult,
): FeishuCardV2 {
	if (!/^[a-f0-9]{64}$/.test(draftId) || !input.trim() || input.length > 12000) throw new Error("非法提示词预览");
	// Feishu input fields are bounded at 1000 UTF-16 units here. Never split a surrogate pair.
	const parts: string[] = [];
	for (let start = 0; start < input.length; ) {
		let end = Math.min(start + 1000, input.length);
		if (end < input.length && /[\uD800-\uDBFF]/.test(input[end - 1]) && /[\uDC00-\uDFFF]/.test(input[end])) end--;
		parts.push(input.slice(start, end));
		start = end;
	}
	const removePunctuation = (text: string) => text.replace(/[\p{P}\s]/gu, "");
	const changeNotice =
		originalInput === undefined
			? ""
			: input === originalInput
				? "模型返回了原文，未提供改写。你仍可自行编辑后确认发送。\n"
				: removePunctuation(input) === removePunctuation(originalInput)
					? "仅调整了标点或空白，没有内容细化，请检查是否满足需求。\n"
					: "";
	return {
		schema: "2.0",
		config: { enable_forward: false },
		header: {
			title: { tag: "plain_text", content: "优化结果预览（尚未执行）" },
			template: "turquoise",
			text_tag_list: [{ tag: "text_tag", text: { tag: "plain_text", content: "待确认" }, color: "turquoise" }],
		},
		body: {
			elements: [
				{
					tag: "markdown",
					content: `${changeNotice}请检查并修改下方提示词，点击“确认发送”后才交给Agent执行。只有最终确认文本进入会话上下文。有效期沿用原表单的30分钟，仅创建者可确认。${parts.length > 1 ? "长文本按顺序分段编辑，发送时直接拼接，不自动插入换行。" : ""}`,
				},
				...(details
					? [
							{
								tag: "div",
								text: {
									tag: "plain_text",
									content: [
										`任务类型：${details.taskType}`,
										`改动说明（模型建议）：\n${details.changes.join("\n")}`,
										`假设：${details.assumptions.length ? details.assumptions.join("；") : "无"}`,
										`待确认信息：${details.openQuestions.length ? details.openQuestions.join("；") : "无"}`,
										"以上说明不随任务发送。请把需要保留的补充信息写进下方提示词。",
									].join("\n\n"),
								},
							},
						]
					: []),
				{
					tag: "form",
					name: "prompt_preview_form",
					elements: [
						...parts.map((part, i) => ({
							tag: "input",
							name: i === 0 ? "prompt_input" : `prompt_input_${i + 1}`,
							input_type: "multiline_text",
							required: parts.length === 1,
							max_length: 1000,
							default_value: part,
							label: {
								tag: "plain_text",
								content:
									parts.length === 1
										? "优化后的提示词（可编辑）"
										: `优化后的提示词 ${i + 1}/${parts.length}（可编辑）`,
							},
						})),
						{
							tag: "button",
							name: "confirm_send",
							type: "primary",
							text: { tag: "plain_text", content: "确认发送" },
							form_action_type: "submit",
							behaviors: [
								{ type: "callback", value: { action: "prompt_confirm", draftId, inputParts: parts.length } },
							],
						},
					],
				},
			],
		},
	};
}

export function buildPromptClosedCard(state: "submitted" | "failed", reason?: string): FeishuCardV2 {
	return {
		schema: "2.0",
		config: { enable_forward: false },
		header: {
			title: { tag: "plain_text", content: state === "submitted" ? "提示词已提交" : "提示词未执行" },
			template: state === "submitted" ? "green" : "red",
		},
		body: {
			elements: [
				{
					tag: "markdown",
					content:
						state === "submitted"
							? "输入表单已收起，正在处理本次提交（不代表任务完成）。下一项任务请点击置顶任务入口中的“输入任务”。"
							: `${reason ?? "本次任务未执行。"} 输入表单已收起；请点击任务入口的“输入任务”新建表单。`,
				},
			],
		},
	};
}
