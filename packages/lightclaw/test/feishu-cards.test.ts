import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider, Type } from "@mariozechner/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentRunner } from "../src/agent.js";
import { loadConfigForDiagnostics } from "../src/config.js";
import { FeishuBot } from "../src/feishu.js";
import { buildApprovalListCard, buildGoalStatusCard, buildRunCard, formatRunUsageLine } from "../src/feishu-cards.js";
import { GoalStore } from "../src/goals/store.js";
import type { ApprovalTicket } from "../src/policy/approvals.js";
import { createLightClawRuntime } from "../src/runtime.js";
import { ChannelStore } from "../src/store.js";

const sdk = vi.hoisted(() => ({
	feishu: new Map<string, (event: unknown) => Promise<unknown>>(),
	create: vi.fn(
		async (_args: unknown): Promise<{ code: number; msg?: string; data?: { message_id?: string } }> => ({
			code: 0,
			data: { message_id: "card-msg-1" },
		}),
	),
	edit: vi.fn(async (_args: unknown) => ({ code: 0 })),
	patchCard: vi.fn(async (_args: unknown) => ({ code: 0 })),
	recall: vi.fn(async (_args: unknown) => ({ code: 0 })),
	reply: vi.fn(async (_args: unknown) => ({ code: 0, data: { message_id: "thread-1" } })),
	wsStart: vi.fn(async () => {}),
	wsStop: vi.fn(),
}));

vi.mock("@larksuiteoapi/node-sdk", () => ({
	Domain: { Feishu: "feishu" },
	LoggerLevel: { info: "info", warn: "warn", error: "error" },
	defaultHttpInstance: { request: vi.fn() },
	EventDispatcher: class {
		register(entries: Record<string, (event: unknown) => Promise<unknown>>) {
			for (const [name, fn] of Object.entries(entries)) sdk.feishu.set(name, fn);
			return this;
		}
	},
	Client: class {
		request = async () => ({ bot: { open_id: "BOT" } });
		im = {
			v1: {
				chat: { list: async () => ({ code: 0, data: { items: [] } }) },
				message: {
					create: sdk.create,
					update: sdk.edit,
					patch: sdk.patchCard,
					delete: sdk.recall,
					reply: sdk.reply,
				},
				file: { create: vi.fn() },
				messageResource: { get: vi.fn() },
			},
		};
	},
	WSClient: class {
		start = sdk.wsStart;
		close = sdk.wsStop;
	},
}));

const roots: string[] = [];

beforeEach(() => {
	vi.clearAllMocks();
	sdk.feishu.clear();
	let seq = 0;
	sdk.create.mockImplementation(async () => ({
		code: 0,
		data: { message_id: `card-${++seq}` },
	}));
	sdk.patchCard.mockResolvedValue({ code: 0 });
});

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Feishu Card 2.0 builders", () => {
	it("renders Markdown answer, collapsible tool panel, and usage footer without Slack mrkdwn leakage", () => {
		const tools = Array.from({ length: 25 }, (_, i) => ({
			id: `call-${i + 1}`,
			toolName: "bash",
			label: `步骤 ${i + 1}`,
			status: (i === 24 ? "error" : "ok") as "ok" | "error",
			durationMs: 120,
			detail: i === 24 ? "exit code 1" : undefined,
		}));
		const card = buildRunCard({
			phase: "completed",
			answerText: "## 分析结论\n\n- **状态**：通过\n- 代码示例：`npm run check`",
			tools,
			approvals: [],
			usage: {
				durationMs: 2400,
				inputTokens: 1000,
				cacheReadTokens: 4000,
				cacheWriteTokens: 0,
				outputTokens: 350,
				totalCost: 0.0025,
				contextTokens: 5350,
				contextWindow: 128000,
			},
		});

		expect(card.schema).toBe("2.0");
		expect(card.header.template).toBe("green");
		const serialized = JSON.stringify(card);
		expect(serialized).toContain("## 分析结论");
		expect(serialized).toContain("collapsible_panel");
		expect(serialized).toContain("已折叠更早的 5 次工具调用");
		expect(serialized).toContain("缓存命中 80%");
		expect(serialized).toContain("$0.0025");
		expect(serialized).not.toContain("_→");
		expect(serialized).not.toContain("*Usage Summary*");

		const panel = card.body.elements.find((el) => el.tag === "collapsible_panel") as { expanded: boolean };
		expect(panel.expanded).toBe(false);
	});

	it("renders interactive goal confirmation and approval buttons with schema 2.0 column_set", () => {
		const root = mkdtempSync(join(tmpdir(), "goal-card-unit-"));
		roots.push(root);
		const store = new GoalStore({
			channelDir: join(root, "work", "chan"),
			controlChannelDir: join(root, "control", "chan"),
			limits: { maxCycles: 8, maxFailures: 2, maxStaleCycles: 2 },
		});
		const emptyCard = buildGoalStatusCard(undefined);
		expect(emptyCard.header.template).toBe("wathet");

		const ticket: ApprovalTicket = {
			id: "a".repeat(32),
			channelId: "chan",
			signature: "sig",
			toolName: "bash",
			summary: "rm -rf build",
			reason: "递归删除需要确认",
			capabilities: ["exec"],
			ownerUserId: "user-1",
			status: "pending",
			createdAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 600_000).toISOString(),
		};
		const approvalCard = buildApprovalListCard([ticket], "待审批操作（1）");
		expect(approvalCard.header.template).toBe("orange");
		const approvalJson = JSON.stringify(approvalCard);
		expect(approvalJson).toContain("approval_decide");
		expect(approvalJson).toContain("批准并继续");
		expect(approvalJson).toContain("拒绝该操作");
		expect(store.get()).toBeUndefined();
	});

	it("formats usage line cleanly even when cost is zero", () => {
		const line = formatRunUsageLine({
			durationMs: 1100,
			inputTokens: 200,
			cacheReadTokens: 800,
			cacheWriteTokens: 0,
			outputTokens: 120,
			totalCost: 0,
			contextTokens: 1120,
			contextWindow: 100000,
		});
		expect(line).toContain("耗时 1.1s");
		expect(line).toContain("输入 1.0k (缓存命中 80%)");
		expect(line).toContain("输出 120");
		expect(line).toContain("上下文 1.1%");
		expect(line).not.toContain("费用");
	});
});

describe("Feishu Card 2.0 runtime throttling and interactive callbacks", () => {
	it("completes a 30-tool-call burst via throttled card patches without hitting Feishu's 20-edit text cap", async () => {
		const root = mkdtempSync(join(tmpdir(), "feishu-30-tools-"));
		roots.push(root);
		const work = join(root, "work");
		const control = join(root, "control");
		mkdirSync(work, { recursive: true });

		const provider = registerFauxProvider();
		const stepSchema = Type.Object({ label: Type.String() });
		const fastTool: AgentTool<typeof stepSchema> & { capabilities: readonly ["fs:read"] } = {
			name: "fast_probe",
			label: "fast_probe",
			description: "Deterministic fast probe",
			capabilities: ["fs:read"],
			parameters: stepSchema,
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
		};

		const responses = Array.from({ length: 30 }, (_, idx) =>
			fauxAssistantMessage(fauxToolCall("fast_probe", { label: `检查项 ${idx + 1}` }), { stopReason: "toolUse" }),
		);
		responses.push(fauxAssistantMessage("### 全部 30 项检查已完成\n\n结果均正常。"));
		provider.setResponses(responses);

		const config = {
			...loadConfigForDiagnostics({}),
			transport: "feishu" as const,
			controlDir: control,
			feishuCardPatchIntervalMs: 5_000,
		};
		const runtime = await createLightClawRuntime({
			config,
			workingDir: work,
			sandbox: { type: "host" },
			createTransport: (handler, inbox) =>
				new FeishuBot(handler, {
					appId: "fictional",
					appSecret: "fictional",
					workingDir: work,
					inbox,
					store: new ChannelStore({ workingDir: work }),
				}),
			createRunner: (sandbox, id, dir, cfg, goals, overrides) =>
				createAgentRunner(sandbox, id, dir, cfg, goals, {
					...overrides,
					model: provider.getModel(),
					tools: [fastTool],
					apiKey: "faux",
					inMemoryState: true,
					quiet: true,
				}),
		});

		try {
			await runtime.start();
			await sdk.feishu.get("im.message.receive_v1")!({
				sender: { sender_id: { open_id: "owner" } },
				message: {
					message_id: "burst-1",
					chat_id: "channel",
					chat_type: "p2p",
					message_type: "text",
					content: JSON.stringify({ text: "执行 30 步巡检" }),
				},
			});
			await runtime.idle();

			// Plain-text 20-edit endpoint is never invoked for structured run cards.
			expect(sdk.edit).not.toHaveBeenCalled();
			// Initial card creation + final authoritative patch (intermediate 60 tool events coalesced).
			expect(sdk.create).toHaveBeenCalledOnce();
			expect(sdk.patchCard.mock.calls.length).toBeLessThanOrEqual(4);

			const finalPatch = sdk.patchCard.mock.calls.at(-1)?.[0] as { data: { content: string } };
			const finalCard = JSON.parse(finalPatch.data.content);
			expect(finalCard.header.template).toBe("green");
			expect(finalPatch.data.content).toContain("全部 30 项检查已完成");
			expect(finalPatch.data.content).toContain("工具调用轨迹（共 30 步）");
		} finally {
			await runtime.shutdown();
			provider.unregister();
		}
	});

	it("handles interactive approval and manual goal confirmation button callbacks with strict actor authorization", async () => {
		const root = mkdtempSync(join(tmpdir(), "feishu-interactive-actions-"));
		roots.push(root);
		const work = join(root, "work");
		const control = join(root, "control");
		mkdirSync(join(work, "channel"), { recursive: true });
		writeFileSync(join(work, "channel", "deliverable.md"), "DRAFT_READY");

		const provider = registerFauxProvider();
		const dangerSchema = Type.Object({ label: Type.String(), command: Type.String() });
		let dangerExecuted = 0;
		const mockBash: AgentTool<typeof dangerSchema> & { capabilities: readonly ["exec"] } = {
			name: "bash",
			label: "bash",
			description: "Mock bash",
			capabilities: ["exec"],
			parameters: dangerSchema,
			execute: async () => {
				dangerExecuted++;
				return { content: [{ type: "text", text: "executed" }], details: undefined };
			},
		};

		provider.setResponses([
			// Turn 1: outsider triggers untrusted exec -> intercepted with approval card button
			fauxAssistantMessage(fauxToolCall("bash", { label: "危险清理", command: "rm -rf /tmp/demo" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("等待管理员点击卡片按钮批准。"),
			// Turn 2: after trusted owner clicks "批准并继续", retries identical command and succeeds
			fauxAssistantMessage(fauxToolCall("bash", { label: "危险清理", command: "rm -rf /tmp/demo" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("已获批准并执行完成。"),
		]);

		const config = {
			...loadConfigForDiagnostics({}),
			transport: "feishu" as const,
			controlDir: control,
			trustedUserIds: ["owner"],
		};
		const runtime = await createLightClawRuntime({
			config,
			workingDir: work,
			sandbox: { type: "host" },
			createTransport: (handler, inbox) =>
				new FeishuBot(handler, {
					appId: "fictional",
					appSecret: "fictional",
					workingDir: work,
					inbox,
					store: new ChannelStore({ workingDir: work }),
				}),
			createRunner: (sandbox, id, dir, cfg, goals, overrides) =>
				createAgentRunner(sandbox, id, dir, cfg, goals, {
					...overrides,
					model: provider.getModel(),
					tools: [mockBash],
					apiKey: "faux",
					inMemoryState: true,
					quiet: true,
				}),
		});

		try {
			await runtime.start();
			await sdk.feishu.get("im.message.receive_v1")!({
				sender: { sender_id: { open_id: "outsider" } },
				message: {
					message_id: "msg-untrusted",
					chat_id: "channel",
					chat_type: "group",
					message_type: "text",
					mentions: [{ key: "@_user_1", id: { open_id: "BOT" } }],
					content: JSON.stringify({ text: "@_user_1 清理临时目录" }),
				},
			});
			await runtime.idle();
			expect(dangerExecuted).toBe(0);

			const approvalPatch = sdk.patchCard.mock.calls.at(-1)?.[0] as { data: { content: string } };
			expect(approvalPatch.data.content).toContain("approval_decide");
			const ticketMatch = /"ticketId":"([a-f0-9]{32})"/.exec(approvalPatch.data.content);
			expect(ticketMatch).not.toBeNull();
			const ticketId = ticketMatch![1];

			// Outsider clicking "批准并继续" on the card cannot self-approve
			await sdk.feishu.get("card.action.trigger")!({
				context: { open_chat_id: "channel", open_message_id: "card-1" },
				operator: { open_id: "outsider" },
				action: { value: { action: "approval_decide", decision: "approve", ticketId } },
			});
			await runtime.idle();
			expect(dangerExecuted).toBe(0);

			// Trusted owner clicking "批准并继续" approves and resumes execution
			await sdk.feishu.get("card.action.trigger")!({
				context: { open_chat_id: "channel", open_message_id: "card-1" },
				operator: { open_id: "owner" },
				action: { value: { action: "approval_decide", decision: "approve", ticketId } },
			});
			await runtime.idle();
			expect(dangerExecuted).toBe(1);

			// Also verify manual goal confirmation via card button
			const goals = runtime.goalStore("channel");
			const goal = await goals.create(
				{ objective: "整理交付物", ownerUserId: "owner", acceptance: { mode: "manual" } },
				new AbortController().signal,
			);
			const req = await goals.requestCompletion(
				{
					summary: "已生成交付物",
					evidence: ["deliverable.md"],
					deliverables: { kind: "files", paths: ["deliverable.md"] },
				},
				{
					channelDir: join(work, "channel"),
					sandbox: { type: "host" },
					signal: new AbortController().signal,
					assertActive: () => {},
					reserveCommand: () => ({ timeoutSeconds: 1 }),
					executor: { getWorkspacePath: (p) => p, exec: async () => ({ code: 0, stdout: "", stderr: "" }) },
				},
			);
			expect(goals.get()?.status).toBe("awaiting_confirmation");

			// Non-creator cannot confirm via button
			await sdk.feishu.get("card.action.trigger")!({
				token: "tok-other",
				context: { open_chat_id: "channel", open_message_id: "card-goal" },
				operator: { open_id: "outsider" },
				action: {
					value: {
						action: "goal_control",
						command: "confirm",
						goalId: goal.id,
						attemptId: req.report.attemptId,
					},
				},
			});
			await runtime.idle();
			expect(goals.get()?.status).toBe("awaiting_confirmation");

			// Creator confirms via button -> transitions to completed
			await sdk.feishu.get("card.action.trigger")!({
				token: "tok-owner",
				context: { open_chat_id: "channel", open_message_id: "card-goal" },
				operator: { open_id: "owner" },
				action: {
					value: {
						action: "goal_control",
						command: "confirm",
						goalId: goal.id,
						attemptId: req.report.attemptId,
					},
				},
			});
			await runtime.idle();
			expect(goals.get()?.status).toBe("completed");
		} finally {
			await runtime.shutdown();
			provider.unregister();
		}
	});
});
