import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentRunner } from "../src/agent.js";
import { resolveAuditDirectory } from "../src/audit/storage.js";
import type { LightClawConfig } from "../src/config.js";
import { GoalStore } from "../src/goals/store.js";
import {
	collectScopedMemoryFiles,
	createMemoryLintTool,
	lintMemoryLayout,
	type MemoryScopeConfig,
} from "../src/memory/layout-lint.js";
import { createMemorySearchTool, MemoryRetrievalTracker, searchScopedMemoryFiles } from "../src/memory/search.js";
import { MEMORY_INDEX_BYTES, readMemoryIndex } from "../src/memory-loader.js";
import { ChannelStore } from "../src/store.js";
import type { ChatContext } from "../src/transport.js";

const tempRoots: string[] = [];

function createTempWorkspace(): {
	root: string;
	workspace: string;
	channelDir: string;
	scope: MemoryScopeConfig;
} {
	const root = mkdtempSync(join(tmpdir(), "lightclaw-memory-loop-"));
	tempRoots.push(root);
	const workspace = join(root, "workspace");
	const channelDir = join(workspace, "chat-a");
	mkdirSync(join(workspace, ".shared", "memory"), { recursive: true });
	mkdirSync(join(channelDir, "memory"), { recursive: true });
	mkdirSync(join(workspace, "chat-b", "memory"), { recursive: true });
	return {
		root,
		workspace,
		channelDir,
		scope: {
			workspaceHostDir: workspace,
			channelDir,
			channelId: "chat-a",
			visibleWorkspaceRoot: workspace,
			channelIsolated: false,
		},
	};
}

afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of tempRoots.splice(0)) {
		if (existsSync(root)) rmSync(root, { recursive: true, force: true });
	}
});

describe("memory_search content-first ranking and scope isolation", () => {
	it("ranks substantive note lines ahead of headings/index links and diversifies per file", async () => {
		const { workspace, channelDir, scope } = createTempWorkspace();
		writeFileSync(
			join(channelDir, "MEMORY.md"),
			["# Channel Memory", "- [网关部署规范](memory/gateway.md)", "- [告警阈值规范](memory/alerts.md)"].join("\n"),
		);
		writeFileSync(
			join(channelDir, "memory", "gateway.md"),
			[
				"# 网关部署规范",
				"- 生产网关探活超时为 3 秒",
				"- 网关灰度比例默认 10%",
				"- 网关回滚命令需保留上一版本镜像",
			].join("\n"),
		);
		writeFileSync(
			join(channelDir, "memory", "alerts.md"),
			["# 网关告警阈值", "- 网关 5xx 比例超过 1% 触发一级告警"].join("\n"),
		);
		// Symlink pointing to another channel's note must be ignored.
		writeFileSync(join(workspace, "chat-b", "memory", "secret.md"), "网关私有密钥 secret-b");
		symlinkSync(join(workspace, "chat-b", "memory", "secret.md"), join(channelDir, "memory", "leak.md"));

		const files = collectScopedMemoryFiles(scope);
		const hits = searchScopedMemoryFiles(files, "网关", 4);
		expect(hits).toHaveLength(4);
		// Content lines from alerts.md and gateway.md should come ahead of `#` headings and `[...](...)` links,
		// and round-robin across alerts.md and gateway.md before taking a second hit from gateway.md.
		expect(hits[0].relativePath).toBe("chat-a/memory/alerts.md");
		expect(hits[0].structural).toBe(false);
		expect(hits[1].relativePath).toBe("chat-a/memory/gateway.md");
		expect(hits[1].structural).toBe(false);
		expect(hits[2].relativePath).toBe("chat-a/memory/gateway.md");
		expect(hits[2].structural).toBe(false);
		expect(hits.some((h) => h.excerpt.includes("secret-b"))).toBe(false);

		// Multi-term fallback when exact phrase is absent on a line
		const tracker = new MemoryRetrievalTracker(workspace, "chat-a");
		const searchTool = createMemorySearchTool(scope, tracker);
		const res = await searchTool.execute("tc-1", { label: "查灰度", query: "网关 10%" });
		const text = res.content[0]?.type === "text" ? res.content[0].text : "";
		expect(text).toContain("网关灰度比例默认 10%");
		expect(tracker.unopenedLeads()).toEqual([join(channelDir, "memory", "gateway.md")]);
	});

	it("omits global MEMORY.md when channelIsolated is true while preserving .shared/memory", () => {
		const { workspace, channelDir, scope } = createTempWorkspace();
		writeFileSync(join(workspace, "MEMORY.md"), "- 全局索引条目");
		writeFileSync(join(workspace, ".shared", "memory", "team.md"), "- 共享规范条目");
		writeFileSync(join(channelDir, "MEMORY.md"), "- 频道索引条目");

		const isolatedFiles = collectScopedMemoryFiles({
			...scope,
			visibleWorkspaceRoot: "/workspace",
			channelIsolated: true,
		});
		expect(isolatedFiles.map((f) => f.relativePath)).toEqual([".shared/memory/team.md", "chat-a/MEMORY.md"]);
		expect(isolatedFiles[0].visiblePath).toBe("/workspace/.shared/memory/team.md");
	});
});

describe("memory_lint deterministic layout and supersedes verification", () => {
	it("passes clean layouts and detects budget, link, orphan, duplicate, conflict, and supersedes defects", async () => {
		const { channelDir, scope } = createTempWorkspace();
		writeFileSync(
			join(channelDir, "MEMORY.md"),
			[
				"# Channel Index",
				"- [id: port-v2] [supersedes: port-v1] 服务端口统一为 8088",
				"- [部署手册](memory/deploy.md)",
			].join("\n"),
		);
		writeFileSync(join(channelDir, "memory", "deploy.md"), "# 部署手册\n- 发布前先执行冒烟检查\n");

		const lintTool = createMemoryLintTool(scope);
		const okResult = await lintTool.execute("lint-ok", { label: "检查记忆结构" });
		const okText = okResult.content[0]?.type === "text" ? okResult.content[0].text : "";
		expect(okText).toContain("Memory layout OK");

		// Introduce defects: over char/byte budget, duplicate bullet, conflict marker, escaping & dangling links,
		// orphan note, stale superseded entry, and forked supersedes.
		writeFileSync(
			join(channelDir, "MEMORY.md"),
			[
				"# Channel Index",
				"- [id: port-v1] 服务端口统一为 8080",
				"- [id: port-v2] [supersedes: port-v1] 服务端口统一为 8088",
				"- [id: port-v3] [supersedes: port-v1] 服务端口统一为 8090",
				"- 重复规则条目",
				"- 重复规则条目",
				"- [越界链接](../chat-b/MEMORY.md)",
				"- [悬空链接](memory/missing.md)",
				"<<<<<<< HEAD",
				`- 填充内容 ${"长".repeat(1900)}`,
			].join("\n"),
		);
		writeFileSync(join(channelDir, "memory", "orphan.md"), "# 未链接孤立笔记\n- 内容\n");

		const findings = lintMemoryLayout(collectScopedMemoryFiles(scope));
		const kinds = new Set(findings.map((f) => f.kind));
		expect(kinds.has("over_byte_budget")).toBe(true);
		expect(kinds.has("over_char_budget")).toBe(true);
		expect(kinds.has("duplicate_line")).toBe(true);
		expect(kinds.has("conflict_marker")).toBe(true);
		expect(kinds.has("invalid_link")).toBe(true);
		expect(kinds.has("dangling_link")).toBe(true);
		expect(kinds.has("orphan_note")).toBe(true);
		expect(kinds.has("stale_superseded_entry")).toBe(true);
		expect(kinds.has("forked_supersedes")).toBe(true);
	});
});

describe("readMemoryIndex priority standing-rule promotion", () => {
	it("promotes [rule] and [supersedes: ...] lines past the 4 KiB cutoff without exceeding byte budget", () => {
		const { channelDir } = createTempWorkspace();
		const indexPath = join(channelDir, "MEMORY.md");
		const regularLines = Array.from({ length: 80 }, (_, idx) => `- 普通历史备注条目 #${idx + 1}：常规背景信息填充`);
		const content = [
			"# Channel Standing Index",
			...regularLines,
			"- [rule] 严禁未经确认修改生产配置",
			"- [supersedes: api-v1] [id: api-v2] 内部网关地址已迁移至 https://gw-v2.internal",
		].join("\n");
		expect(Buffer.byteLength(content, "utf8")).toBeGreaterThan(MEMORY_INDEX_BYTES);
		writeFileSync(indexPath, content);

		const rendered = readMemoryIndex(indexPath, "Channel-Specific Memory", "Read MEMORY.md for omitted entries.");
		expect(rendered).toBeDefined();
		expect(rendered).toContain("# Channel Standing Index");
		expect(rendered).toContain("- [rule] 严禁未经确认修改生产配置");
		expect(rendered).toContain("- [supersedes: api-v1] [id: api-v2] 内部网关地址已迁移至 https://gw-v2.internal");
		expect(rendered).toContain("[Memory index exceeds 4 KiB. Read MEMORY.md for omitted entries.]");

		const bodyWithoutHeaderAndHint = rendered!
			.replace(/^### Channel-Specific Memory\n/, "")
			.replace(/\n\[Memory index exceeds 4 KiB\..*\]$/, "");
		expect(Buffer.byteLength(bodyWithoutHeaderAndHint, "utf8")).toBeLessThanOrEqual(MEMORY_INDEX_BYTES);
	});
});

describe("createAgentRunner closed-loop memory abstention guard", () => {
	it("intercepts premature abstention once, forces read on unopened search hits, preserves draft usage, and suppresses premature text", async () => {
		vi.stubEnv("LIGHTCLAW_DEBUG_PAYLOADS", "0");
		const { root, workspace, channelDir } = createTempWorkspace();
		writeFileSync(join(channelDir, "MEMORY.md"), "# 频道记忆\n- [灾备部署规范](memory/deploy.md)\n");
		const deployNotePath = join(channelDir, "memory", "deploy.md");
		writeFileSync(
			deployNotePath,
			["# 灾备部署规范", "- 灾备演练窗口：每周三凌晨", "- 灾备回滚独立端口：8088"].join("\n"),
		);

		const faux = registerFauxProvider({ tokenSize: { min: 4, max: 4 } });
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("memory_search", {
					label: "检索灾备部署规范",
					query: "灾备演练窗口",
				}),
				{ stopReason: "toolUse" },
			),
			// Model sees only line 2 from memory_search and lazily abstains without opening deploy.md
			fauxAssistantMessage("记忆中未记录灾备回滚独立端口。"),
			// After runtime guard forces `read` on deploy.md, verify note content was delivered and answer accurately
			(context) => {
				const serialized = JSON.stringify(context.messages);
				expect(serialized).toContain("灾备回滚独立端口：8088");
				return fauxAssistantMessage("灾备回滚独立端口为 8088。");
			},
		]);

		const config: LightClawConfig = {
			transport: "feishu",
			modelProvider: "unused",
			modelId: "unused",
			maxGoalCycles: 8,
			maxGoalFailures: 2,
			maxStaleCycles: 2,
			modelPricingJson: JSON.stringify({
				"*": { input: 10, output: 20 },
			}),
		};
		const goals = new GoalStore({
			channelDir,
			controlChannelDir: join(root, "control", "chat-a"),
			limits: { maxCycles: 8, maxFailures: 2, maxStaleCycles: 2 },
		});
		const mainDelivered: string[] = [];
		const toolSteps: Array<{ toolName: string; status: string }> = [];
		const ctx: ChatContext = {
			message: {
				text: "灾备回滚独立端口是多少？",
				rawText: "灾备回滚独立端口是多少？",
				user: "u-owner",
				userName: "owner",
				channel: "chat-a",
				ts: "101",
				attachments: [],
			},
			channelName: "chat-a",
			channels: [],
			users: [],
			respond: async (text) => {
				mainDelivered.push(text);
			},
			replaceMessage: async (text) => {
				mainDelivered.push(text);
			},
			respondInThread: async () => {},
			setTyping: async () => {},
			uploadFile: async () => {},
			setWorking: async () => {},
			deleteMessage: async () => {},
			recordToolStep: async (step) => {
				toolSteps.push({ toolName: step.toolName, status: step.status });
			},
		};

		const runner = createAgentRunner({ type: "host" }, "chat-a", channelDir, config, goals, {
			model: faux.getModel(),
			apiKey: "faux-key",
			inMemoryState: true,
			quiet: true,
		});
		try {
			const result = await runner.run(ctx, new ChannelStore({ workingDir: workspace }));
			expect(result.stopReason).toBe("stop");
			expect(result.memoryGuardTriggered).toBe(true);
			expect(result.forcedMemoryReads).toEqual([deployNotePath]);
			expect(faux.state.callCount).toBe(3);
			// Both memory_search and the synthesized read executed cleanly through the tool pipeline
			expect(result.toolCalls).toBe(2);
			expect(toolSteps.some((s) => s.toolName === "memory_search" && s.status === "ok")).toBe(true);
			expect(toolSteps.some((s) => s.toolName === "read" && s.status === "ok")).toBe(true);
			// Premature abstention text was never flashed to the user
			expect(mainDelivered.some((m) => m.includes("未记录"))).toBe(false);
			expect(mainDelivered.at(-1)).toBe("灾备回滚独立端口为 8088。");
			// Provider usage from all 3 turns (including the intercepted abstention draft) is accounted for
			expect(result.cost).toBeGreaterThan(0);

			const auditLog = readFileSync(join(resolveAuditDirectory(workspace), "runs.jsonl"), "utf8");
			expect(auditLog).toContain('"type":"memory_guard_triggered"');
			// All 3 model attempts are present in audit and none lost usage
			const attempts = auditLog
				.trim()
				.split("\n")
				.map(
					(line) =>
						JSON.parse(line) as { type: string; modelAttempt?: { usage?: { input: number; output: number } } },
				)
				.filter((entry) => entry.type === "model_attempt");
			expect(attempts).toHaveLength(3);
			const sumAttemptOutput = attempts.reduce((acc, item) => acc + (item.modelAttempt?.usage?.output ?? 0), 0);
			expect(result.outputTokens).toBe(sumAttemptOutput);
		} finally {
			runner.dispose();
			faux.unregister();
		}
	});

	it("does not trigger abstention guard when matched note was already read", async () => {
		vi.stubEnv("LIGHTCLAW_DEBUG_PAYLOADS", "0");
		const { root, workspace, channelDir } = createTempWorkspace();
		const deployNotePath = join(channelDir, "memory", "deploy.md");
		writeFileSync(deployNotePath, "# 灾备部署规范\n- 灾备演练窗口：每周三凌晨\n");

		const faux = registerFauxProvider();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("memory_search", { label: "检索灾备", query: "灾备演练" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("read", { label: "读取 deploy.md", path: deployNotePath }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("已查阅 deploy.md，记忆中未记录数据库密码。"),
		]);

		const config: LightClawConfig = {
			transport: "feishu",
			modelProvider: "unused",
			modelId: "unused",
			maxGoalCycles: 8,
			maxGoalFailures: 2,
			maxStaleCycles: 2,
		};
		const goals = new GoalStore({
			channelDir,
			controlChannelDir: join(root, "control", "chat-a"),
			limits: { maxCycles: 8, maxFailures: 2, maxStaleCycles: 2 },
		});
		const delivered: string[] = [];
		const ctx: ChatContext = {
			message: {
				text: "数据库密码是多少？",
				rawText: "数据库密码是多少？",
				user: "u-owner",
				channel: "chat-a",
				ts: "102",
				attachments: [],
			},
			channels: [],
			users: [],
			respond: async (text) => {
				delivered.push(text);
			},
			replaceMessage: async (text) => {
				delivered.push(text);
			},
			respondInThread: async () => {},
			setTyping: async () => {},
			uploadFile: async () => {},
			setWorking: async () => {},
			deleteMessage: async () => {},
		};

		const runner = createAgentRunner({ type: "host" }, "chat-a", channelDir, config, goals, {
			model: faux.getModel(),
			apiKey: "faux-key",
			inMemoryState: true,
			quiet: true,
		});
		try {
			const result = await runner.run(ctx, new ChannelStore({ workingDir: workspace }));
			expect(result.stopReason).toBe("stop");
			expect(result.memoryGuardTriggered).toBeUndefined();
			expect(faux.state.callCount).toBe(3);
			expect(delivered.at(-1)).toContain("未记录数据库密码");
		} finally {
			runner.dispose();
			faux.unregister();
		}
	});
});
