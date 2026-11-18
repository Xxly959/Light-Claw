import { randomBytes } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { releaseArchiveReservation, reserveArchiveBytes } from "../resource-policy.js";
import {
	type Executor,
	MAX_EXEC_TIMEOUT_SECONDS,
	resolveSafeToolArchiveFile,
	type ToolArchiveConfig,
} from "../sandbox.js";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult, truncateTail } from "./truncate.js";

const bashSchema = Type.Object({
	label: Type.String({ description: "Brief description of what this command does (shown to user)" }),
	command: Type.String({ description: "Bash command to execute" }),
	timeout: Type.Optional(
		Type.Number({
			exclusiveMinimum: 0,
			maximum: MAX_EXEC_TIMEOUT_SECONDS,
			description: "Timeout in seconds (defaults to the configured executor timeout, 120 seconds by default)",
		}),
	),
});

interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	visibleOutputPath?: string;
}

export function createBashTool(executor: Executor, archiveConfig?: ToolArchiveConfig): AgentTool<typeof bashSchema> {
	return {
		name: "bash",
		label: "bash",
		description: `Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.`,
		parameters: bashSchema,
		execute: async (
			_toolCallId: string,
			{ command, timeout }: { label: string; command: string; timeout?: number },
			signal?: AbortSignal,
		) => {
			const result = await executor.exec(command, { timeout, signal });
			let output = "";
			if (result.stdout) output += result.stdout;
			if (result.stderr) {
				if (output) output += "\n";
				output += result.stderr;
			}

			// Apply tail truncation
			const truncation = truncateTail(output);
			let tempFilePath = result.fullOutputPath;
			let visibleOutputPath = result.visibleOutputPath ?? result.fullOutputPath;
			if (truncation.truncated && !tempFilePath) {
				const id = randomBytes(8).toString("hex");
				const target = resolveSafeToolArchiveFile(archiveConfig, `lightclaw-bash-${id}.log`);
				tempFilePath = target.hostPath;
				visibleOutputPath = target.visiblePath;
				try {
					reserveArchiveBytes(tempFilePath, Buffer.byteLength(output));
					await writeFile(tempFilePath, output, { encoding: "utf8", signal, mode: 0o600, flag: "wx" });
				} catch (error) {
					await rm(tempFilePath, { force: true });
					throw error;
				} finally {
					releaseArchiveReservation(tempFilePath);
				}
			}
			let outputText = truncation.content || "(no output)";

			// Build details with truncation info
			let details: BashToolDetails | undefined;

			if (truncation.truncated || result.outputTruncated) {
				details = {
					truncation,
					fullOutputPath: tempFilePath,
					visibleOutputPath,
				};

				// Build actionable notice using executor-visible path so Dockerized agents can read it
				const noticePath = visibleOutputPath ?? tempFilePath;
				if (result.outputTruncated) {
					outputText += `\n\n[Executor output preview was truncated. Full output: ${noticePath}]`;
				} else {
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;

					if (truncation.lastLinePartial) {
						// Edge case: last line alone > 50KB
						const lastLineSize = formatSize(Buffer.byteLength(output.split("\n").pop() || "", "utf-8"));
						outputText += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}). Full output: ${noticePath}]`;
					} else if (truncation.truncatedBy === "lines") {
						outputText += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${noticePath}]`;
					} else {
						outputText += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Full output: ${noticePath}]`;
					}
				}
			}

			if (result.code !== 0) {
				throw new Error(`${outputText}\n\nCommand exited with code ${result.code}`.trim());
			}

			return { content: [{ type: "text", text: outputText }], details };
		},
	};
}
