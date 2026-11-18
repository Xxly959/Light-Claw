import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExecutor, type Executor } from "../src/sandbox.js";
import { createBashTool } from "../src/tools/bash.js";
import { createEditTool } from "../src/tools/edit.js";
import { createWriteTool } from "../src/tools/write.js";

const archives: string[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await Promise.all(archives.splice(0).map((path) => rm(path, { force: true })));
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function executor(output: string, code = 0): Executor {
	return { exec: async () => ({ stdout: output, stderr: "", code }), getWorkspacePath: (path) => path };
}

describe("工具输出归档", () => {
	it.each(["x\n".repeat(2010), "界".repeat(18000), "x".repeat(51300)])(
		"截断分支返回时完整文件已经可读 %#",
		async (output) => {
			const result = await createBashTool(executor(output)).execute("test", { label: "test", command: "unused" });
			const path = result.details?.fullOutputPath;
			if (path) archives.push(path);
			expect(path).toBeTypeOf("string");
			if (!path) throw new Error("missing archive");
			expect(await readFile(path, "utf8")).toBe(output);
		},
	);

	it("归档写盘失败作为工具失败返回", async () => {
		vi.stubEnv("TMPDIR", join(tmpdir(), "lightclaw-missing-output-dir", "missing"));
		await expect(
			createBashTool(executor("x\n".repeat(2010))).execute("test", { label: "test", command: "unused" }),
		).rejects.toThrow("ENOENT");
	});

	it("完整归档超过配额时工具失败，不交付不完整归档", async () => {
		vi.stubEnv("LIGHTCLAW_ARCHIVE_MAX_BYTES", "1");
		await expect(
			createBashTool(executor("x\n".repeat(2010))).execute("test", { label: "test", command: "unused" }),
		).rejects.toThrow(/quota/);
	});

	it("UTF-8 写入提示报告字节数", async () => {
		const tool = createWriteTool(executor(""));
		const result = await tool.execute("test", { label: "test", path: "unused", content: "中文😀" });
		expect(result.content).toEqual([{ type: "text", text: "Successfully wrote 10 bytes to unused" }]);
	});

	it("writes and edits payloads > 160 KiB atomically in bounded shell chunks without truncating on failure", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lightclaw-atomic-write-"));
		tempDirs.push(dir);
		const target = join(dir, "large.txt");
		const hostExec = createExecutor({ type: "host" });
		const writeTool = createWriteTool(hostExec);
		const editTool = createEditTool(hostExec);

		// >180 KiB payload with multibyte UTF-8 characters and single quotes across chunk boundaries
		const block = "段落-'quote'-测试中文边界\n".repeat(5500);
		expect(Buffer.byteLength(block, "utf8")).toBeGreaterThan(160 * 1024);

		await writeTool.execute("w1", { label: "write large", path: target, content: `${block}MARKER_OLD\n` });
		expect(readFileSync(target, "utf8")).toBe(`${block}MARKER_OLD\n`);

		await editTool.execute("e1", {
			label: "edit large",
			path: target,
			oldText: "MARKER_OLD",
			newText: "MARKER_NEW",
		});
		expect(readFileSync(target, "utf8")).toBe(`${block}MARKER_NEW\n`);

		// Simulate mid-chunk write failure: original file must remain intact (not truncated)
		let calls = 0;
		const failingExec: Executor = {
			getWorkspacePath: (p) => p,
			exec: async (cmd, opts) => {
				calls++;
				if (calls === 2) return { stdout: "", stderr: "disk error", code: 1 };
				return hostExec.exec(cmd, opts);
			},
		};
		await expect(
			createWriteTool(failingExec).execute("w2", {
				label: "fail mid-stream",
				path: target,
				content: `${block}CORRUPTED`,
			}),
		).rejects.toThrow("disk error");
		expect(readFileSync(target, "utf8")).toBe(`${block}MARKER_NEW\n`);
	});

	it("stores truncated bash archives inside channel workspace with container-visible path and rejects symlink escape", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lightclaw-docker-archive-"));
		tempDirs.push(dir);
		const archiveCfg = { channelDir: dir, visibleChannelDir: "/workspace/chan-1" };
		const longOutput = "line-content\n".repeat(2100);

		const res = await createBashTool(executor(longOutput), archiveCfg).execute("b1", {
			label: "long log",
			command: "unused",
		});
		expect(res.details?.visibleOutputPath).toMatch(/^\/workspace\/chan-1\/scratch\/\.tool-logs\/lightclaw-bash-/);
		expect(res.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("Full output: /workspace/chan-1/scratch/.tool-logs/lightclaw-bash-"),
		});
		expect(readFileSync(res.details!.fullOutputPath!, "utf8")).toBe(longOutput);

		// Replace .tool-logs with a symlink to outside directory -> must reject
		const outside = mkdtempSync(join(tmpdir(), "lightclaw-outside-"));
		tempDirs.push(outside);
		rmSync(join(dir, "scratch", ".tool-logs"), { recursive: true, force: true });
		symlinkSync(outside, join(dir, "scratch", ".tool-logs"));

		await expect(
			createBashTool(executor(longOutput), archiveCfg).execute("b2", { label: "escape", command: "unused" }),
		).rejects.toThrow(/must not be linked/);
	});
});
