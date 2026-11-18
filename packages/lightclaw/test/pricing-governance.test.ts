import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider, Type } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentRunner } from "../src/agent.js";
import { loadConfigForDiagnostics } from "../src/config.js";
import type { RunUsageFooter } from "../src/feishu-cards.js";
import { formatGoalStatus } from "../src/goals/commands.js";
import { GoalStore } from "../src/goals/store.js";
import { logUsageSummary } from "../src/log.js";
import {
	computeCacheHitRatio,
	computeEffectiveBudgetTokens,
	computeUsageCost,
	parseModelPricingJson,
} from "../src/pricing.js";
import { ChannelStore } from "../src/store.js";
import type { ChatContext } from "../src/transport.js";

const tempDirs: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("pricing and token cost governance", () => {
	it("parses custom pricing rates, applies off-peak multipliers, and rejects malformed configs", () => {
		const map = parseModelPricingJson(
			JSON.stringify({
				"deepseek/deepseek-v4-flash": { input: 2, cacheRead: 0.04, output: 8, multiplier: 0.5 },
			}),
		);
		expect(map).toBeDefined();
		const cost = computeUsageCost(
			{ input: 100_000, cacheRead: 900_000, cacheWrite: 0, output: 50_000 },
			map!["deepseek/deepseek-v4-flash"],
		);
		// Peak: 0.20 + 0.036 + 0.40 = 0.636 -> 0.5x off-peak = 0.318
		expect(cost.total).toBeCloseTo(0.318, 6);
		expect(computeCacheHitRatio({ input: 100_000, cacheRead: 900_000, cacheWrite: 0 })).toBeCloseTo(0.9, 6);

		expect(() => loadConfigForDiagnostics({ LIGHTCLAW_MODEL_PRICING_JSON: '{"m":{"input":-1,"output":1}}' })).toThrow(
			/非负/,
		);
		expect(() => loadConfigForDiagnostics({ LIGHTCLAW_RUN_MAX_COST: "0" })).toThrow(/大于 0/);
	});

	it("reports zero-cost gateway token and cache-hit metrics without printing $0.0000 cost lines", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		const summary = logUsageSummary(
			{ channelId: "chan", userName: "alice" },
			{
				input: 500,
				output: 120,
				cacheRead: 1500,
				cacheWrite: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			2120,
			100_000,
		);
		expect(summary).toContain("Tokens: 500 in, 120 out");
		expect(summary).toContain("Cache: 1,500 read (75.0% hit)");
		expect(summary).toContain("Context: 2.1k / 100k (2.1%)");
		expect(summary).not.toContain("$0.0000");

		// Verify runner emits recordUsage for Feishu cards even when model cost is 0
		const root = mkdtempSync(join(tmpdir(), "lightclaw-zero-cost-"));
		tempDirs.push(root);
		const channelDir = join(root, "work", "chan");
		const provider = registerFauxProvider({
			models: [{ id: "free-gw", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		});
		provider.setResponses([fauxAssistantMessage("ok from free gateway")]);

		const goals = new GoalStore({
			channelDir,
			controlChannelDir: join(root, "control", "chan"),
			limits: { maxCycles: 8, maxFailures: 2, maxStaleCycles: 2 },
		});
		const recordedFooters: RunUsageFooter[] = [];
		const ctx: ChatContext = {
			message: { text: "ping", rawText: "ping", user: "u1", channel: "chan", ts: "1", attachments: [] },
			channels: [],
			users: [],
			respond: async () => {},
			replaceMessage: async () => {},
			respondInThread: async () => {},
			setTyping: async () => {},
			uploadFile: async () => {},
			setWorking: async () => {},
			deleteMessage: async () => {},
			recordUsage: async (u) => {
				recordedFooters.push(u);
			},
		};
		const runner = createAgentRunner(
			{ type: "host" },
			"chan",
			channelDir,
			{
				transport: "feishu",
				modelProvider: "faux",
				modelId: "free-gw",
				maxGoalCycles: 8,
				maxGoalFailures: 2,
				maxStaleCycles: 2,
			},
			goals,
			{ model: provider.getModel("free-gw"), apiKey: "faux", tools: [], inMemoryState: true, quiet: true },
		);
		try {
			const res = await runner.run(ctx, new ChannelStore({ workingDir: join(root, "work") }));
			expect(res.cost).toBe(0);
			expect(res.inputTokens).toBeGreaterThan(0);
			expect(recordedFooters).toHaveLength(1);
			expect(recordedFooters[0].inputTokens).toBeGreaterThan(0);
			expect(recordedFooters[0].totalCost).toBe(0);
		} finally {
			runner.dispose();
			provider.unregister();
		}
	});

	it("weights cacheRead tokens in budget calculation and enforces maxRunCost with custom pricing override", async () => {
		expect(
			computeEffectiveBudgetTokens({ input: 2_000, output: 1_000, cacheRead: 90_000, cacheWrite: 0 }, 0.05),
		).toBe(7_500);

		const root = mkdtempSync(join(tmpdir(), "lightclaw-cost-cap-"));
		tempDirs.push(root);
		const channelDir = join(root, "work", "chan");
		const provider = registerFauxProvider();
		const noopSchema = Type.Object({ label: Type.String() });
		const probeTool: AgentTool<typeof noopSchema> & { capabilities: readonly ["fs:read"] } = {
			name: "probe",
			label: "probe",
			description: "probe",
			capabilities: ["fs:read"],
			parameters: noopSchema,
			execute: async () => ({ content: [{ type: "text", text: "probed" }], details: undefined }),
		};

		provider.setResponses([
			fauxAssistantMessage(fauxToolCall("probe", { label: "step 1" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("should be aborted before second turn"),
		]);

		const goals = new GoalStore({
			channelDir,
			controlChannelDir: join(root, "control", "chan"),
			limits: { maxCycles: 8, maxFailures: 2, maxStaleCycles: 2 },
		});
		const runner = createAgentRunner(
			{ type: "host" },
			"chan",
			channelDir,
			{
				transport: "feishu",
				modelProvider: "faux",
				modelId: "faux",
				maxGoalCycles: 8,
				maxGoalFailures: 2,
				maxStaleCycles: 2,
				// Faux computes ~1,500 input tokens on system prompt; at $1,000/1M that exceeds $0.50 on turn 1
				modelPricingJson: JSON.stringify({ "*": { input: 1_000, output: 2_000 } }),
				maxRunCost: 0.5,
			},
			goals,
			{ model: provider.getModel(), apiKey: "faux", tools: [probeTool], inMemoryState: true, quiet: true },
		);
		const ctx: ChatContext = {
			message: {
				text: "expensive run",
				rawText: "expensive run",
				user: "u1",
				channel: "chan",
				ts: "1",
				attachments: [],
			},
			channels: [],
			users: [],
			respond: async () => {},
			replaceMessage: async () => {},
			respondInThread: async () => {},
			setTyping: async () => {},
			uploadFile: async () => {},
			setWorking: async () => {},
			deleteMessage: async () => {},
		};
		try {
			const res = await runner.run(ctx, new ChannelStore({ workingDir: join(root, "work") }));
			expect(res.stopReason).toBe("aborted");
			expect(res.budgetReason).toContain("Run cost budget exhausted");
			expect(res.cost).toBeGreaterThan(0.5);
			expect(provider.state.callCount).toBe(1);
		} finally {
			runner.dispose();
			provider.unregister();
		}
	});

	it("accumulates multi-cycle goal usage and pauses when maxGoalCost is reached", async () => {
		const root = mkdtempSync(join(tmpdir(), "lightclaw-goal-cost-"));
		tempDirs.push(root);
		const store = new GoalStore({
			channelDir: join(root, "work", "chan"),
			controlChannelDir: join(root, "control", "chan"),
			limits: { maxCycles: 8, maxFailures: 2, maxStaleCycles: 2, maxCost: 0.05 },
		});
		await store.create(
			{ objective: "多轮调研报告", ownerUserId: "owner", acceptance: { mode: "manual" } },
			new AbortController().signal,
		);
		store.updateProgress("完成第一阶段");
		const c1 = store.recordCycle(false, true, {
			inputTokens: 2000,
			outputTokens: 500,
			cacheReadTokens: 1500,
			cost: 0.03,
		});
		expect(c1.status).toBe("active");
		expect(c1.usage).toEqual({
			inputTokens: 2000,
			outputTokens: 500,
			cacheReadTokens: 1500,
			totalCost: 0.03,
			incompleteRuns: 0,
		});

		store.updateProgress("完成第二阶段");
		const c2 = store.recordCycle(false, true, {
			inputTokens: 3000,
			outputTokens: 600,
			cacheReadTokens: 2000,
			cost: 0.025,
		});
		expect(c2.status).toBe("paused");
		expect(c2.pauseReason).toContain("达到目标成本上限");
		expect(c2.usage?.totalCost).toBeCloseTo(0.055, 6);
		expect(formatGoalStatus(store.get())).toContain("累计成本 $0.0550");
	});
});
