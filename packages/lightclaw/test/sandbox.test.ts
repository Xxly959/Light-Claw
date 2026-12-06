import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExecutor, parseSandboxArg, sanitizeHostChildEnv } from "../src/sandbox.js";

const archives: string[] = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(archives.splice(0).map((path) => rm(path, { force: true })));
});

function nodeCommand(script: string): string {
	const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
	return `${quote(process.execPath)} -e ${quote(script)}`;
}

describe("宿主执行器错误与输出", () => {
	it("does not echo an invalid sandbox argument containing fictional credentials", () => {
		const output = vi.spyOn(console, "error").mockImplementation(() => {});
		const exit = vi.spyOn(process, "exit").mockImplementation(() => {
			throw new Error("exit");
		});
		const secret = "sk-fictional-sandbox-arg-123456789";
		try {
			expect(() => parseSandboxArg(secret)).toThrow("exit");
			expect(JSON.stringify(output.mock.calls)).not.toContain(secret);
		} finally {
			output.mockRestore();
			exit.mockRestore();
		}
	});
	it("rejects output archive quota exhaustion and still accepts later small commands", async () => {
		vi.stubEnv("LIGHTCLAW_ARCHIVE_MAX_BYTES", "1048576");
		await expect(
			createExecutor({ type: "host" }).exec(nodeCommand("process.stdout.write('x'.repeat(12 * 1024 * 1024))")),
		).rejects.toThrow("archive");
		expect((await createExecutor({ type: "host" }).exec("printf recovered")).stdout).toBe("recovered");
	});
	it("rejects explicit timer overflow before spawning a command", async () => {
		const marker = join(tmpdir(), `lightclaw-invalid-timeout-${process.pid}`);
		archives.push(marker);
		await rm(marker, { force: true });
		await expect(
			createExecutor({ type: "host" }).exec(
				nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`),
				{ timeout: 2147484 },
			),
		).rejects.toThrow("timer");
		expect(existsSync(marker)).toBe(false);
	});
	it("archives UTF-8 stderr fully and preserves a valid tail with private file permissions", async () => {
		const result = await createExecutor({ type: "host" }).exec(
			nodeCommand("process.stderr.write('界'.repeat(4 * 1024 * 1024) + 'UTF8-END')"),
		);
		if (!result.fullOutputPath) throw new Error("missing stderr archive");
		archives.push(result.fullOutputPath);
		expect(result.stderr.endsWith("UTF8-END")).toBe(true);
		expect(result.stderr).not.toContain("\uFFFD");
		const full = await readFile(result.fullOutputPath, "utf8");
		const hash = (text: string) => createHash("sha256").update(text).digest("hex");
		expect(hash(full)).toBe(hash(`${"界".repeat(4 * 1024 * 1024)}UTF8-END`));
		expect((await stat(result.fullOutputPath)).mode & 0o777).toBe(0o600);
	});

	it("rejects host archive failures and permits the next command", async () => {
		vi.stubEnv("TMPDIR", join(tmpdir(), `lightclaw-missing-archive-${process.pid}`, "missing"));
		const executor = createExecutor({ type: "host" });
		await expect(executor.exec(nodeCommand("process.stdout.write('x'.repeat(12 * 1024 * 1024))"))).rejects.toThrow(
			"Command output archive failed",
		);
		expect((await executor.exec("printf recovered")).stdout).toBe("recovered");
	});

	it("finishes a large-output archive before rejecting cancellation", async () => {
		const directory = await mkdtemp(join(tmpdir(), "lightclaw-archive-flushed-"));
		const marker = join(directory, "ready");
		const watcher = watch(directory);
		const ready = new Promise<void>((resolve, reject) => {
			watcher.on("change", () => {
				if (existsSync(marker)) resolve();
			});
			watcher.once("error", reject);
		});
		const controller = new AbortController();
		const script = `process.stdout.write('x'.repeat(12 * 1024 * 1024) + 'CANCEL-END', () => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ready')); setInterval(()=>{},1000);`;
		const pending = createExecutor({ type: "host" })
			.exec(nodeCommand(script), { signal: controller.signal, timeout: 20 })
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		try {
			// Observe completion of the producer write, not an incidental five-second throughput target.
			// The command deadline bounds readiness; propagate real execution failures before waiting forever.
			await Promise.race([
				ready,
				pending.then((error) => {
					throw error instanceof Error ? error : new Error("Command ended before output readiness");
				}),
			]);
			controller.abort();
			const error = await pending;
			if (!(error instanceof Error)) throw new Error("expected aborted command");
			expect(error.message.endsWith("Command aborted")).toBe(true);
			const archive = /Full output: ([^\n]+)/.exec(error.message)?.[1];
			if (!archive) throw new Error("missing cancellation archive");
			archives.push(archive);
			const full = await readFile(archive, "utf8");
			expect(full.length).toBe(12 * 1024 * 1024 + "CANCEL-END".length);
			expect(full.endsWith("CANCEL-END")).toBe(true);
		} finally {
			controller.abort();
			await pending;
			watcher.close();
			await rm(directory, { recursive: true, force: true });
		}
	});
	it("超出捕获上限时归档完整输出并保留末尾", async () => {
		const result = await createExecutor({ type: "host" }).exec(
			nodeCommand("process.stdout.write('x'.repeat(12 * 1024 * 1024) + 'FINAL-SENTINEL')"),
		);
		const archive = (result as typeof result & { fullOutputPath?: string }).fullOutputPath;
		if (archive) archives.push(archive);
		expect(result.stdout.endsWith("FINAL-SENTINEL")).toBe(true);
		expect(archive).toBeTypeOf("string");
		if (!archive) throw new Error("missing archive");
		const full = await readFile(archive, "utf8");
		expect(full.length).toBe(12582926);
		expect(full.endsWith("FINAL-SENTINEL")).toBe(true);
	});

	it("异步 spawn 错误被调用者捕获，进程继续运行", async () => {
		const modulePath = new URL("../src/sandbox.ts", import.meta.url).href;
		const script = `import {createExecutor} from ${JSON.stringify(modulePath)}; try { await createExecutor({type:'host'}).exec('true'); process.exitCode=2; } catch (error) { if (error.code !== 'ENOENT') throw error; console.log('caught ENOENT'); }`;
		const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
			const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
				cwd: fileURLToPath(new URL("..", import.meta.url)),
				env: { ...process.env, PATH: "/lightclaw-no-shell" },
			});
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk: Buffer) => {
				stdout += chunk.toString();
			});
			child.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString();
			});
			child.on("error", reject);
			child.on("close", (code) => resolve({ code, stdout, stderr }));
		});
		expect(result).toEqual({ code: 0, stdout: "caught ENOENT\n", stderr: "" });
	});

	it("预先取消的命令没有副作用", async () => {
		const path = `/tmp/lightclaw-preabort-${process.pid}`;
		await rm(path, { force: true });
		await expect(
			createExecutor({ type: "host" }).exec(nodeCommand(`require('fs').writeFileSync('${path}', 'x')`), {
				signal: AbortSignal.abort(),
			}),
		).rejects.toThrow(/abort/i);
		expect(existsSync(path)).toBe(false);
	});

	it("超时和取消后仍可运行后续命令", async () => {
		const executor = createExecutor({ type: "host" });
		await expect(executor.exec(nodeCommand("setInterval(()=>{},1000)"), { timeout: 0.05 })).rejects.toThrow(
			/timed out/,
		);
		await expect(
			executor.exec(nodeCommand("setInterval(()=>{},1000)"), { signal: AbortSignal.timeout(50) }),
		).rejects.toThrow(/abort/i);
		expect((await executor.exec("printf recovered")).stdout).toBe("recovered");
	});

	it("宿主执行器子进程剥离敏感环境变量并保留 PATH 与 TMPDIR", async () => {
		vi.stubEnv("LIGHTCLAW_HTTP_API_KEYS", "lc_secret_key:alice");
		vi.stubEnv("LIGHTCLAW_MYSQL_PASSWORD", "mysql_secret_123");
		vi.stubEnv("OPENAI_API_KEY", "sk-secret-openai-123");
		vi.stubEnv("LIGHTCLAW_OPS_AUTH_TOKEN", "ops_secret_123");

		const sanitized = sanitizeHostChildEnv(process.env);
		expect(sanitized.LIGHTCLAW_HTTP_API_KEYS).toBeUndefined();
		expect(sanitized.LIGHTCLAW_MYSQL_PASSWORD).toBeUndefined();
		expect(sanitized.OPENAI_API_KEY).toBeUndefined();
		expect(sanitized.LIGHTCLAW_OPS_AUTH_TOKEN).toBeUndefined();
		expect(sanitized.PATH).toBe(process.env.PATH);

		const res = await createExecutor({ type: "host" }).exec(
			nodeCommand(
				"console.log(JSON.stringify({ apiKeys: process.env.LIGHTCLAW_HTTP_API_KEYS ?? null, mysqlPwd: process.env.LIGHTCLAW_MYSQL_PASSWORD ?? null, openai: process.env.OPENAI_API_KEY ?? null, opsToken: process.env.LIGHTCLAW_OPS_AUTH_TOKEN ?? null, hasPath: Boolean(process.env.PATH), hasTmpdir: process.env.TMPDIR !== undefined }))",
			),
		);
		expect(res.code).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({
			apiKeys: null,
			mysqlPwd: null,
			openai: null,
			opsToken: null,
			hasPath: true,
			hasTmpdir: process.env.TMPDIR !== undefined,
		});
	});
});
