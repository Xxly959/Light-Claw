import { randomBytes } from "node:crypto";
import type { Executor } from "../sandbox.js";

/** Keep each shell command well below Linux's 128 KiB MAX_ARG_STRLEN ceiling. */
export const MAX_WRITE_CHUNK_BYTES = 48 * 1024;

export function shellEscape(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

export function splitUtf8Chunks(content: string, maxBytes = MAX_WRITE_CHUNK_BYTES): string[] {
	if (content.length === 0) return [""];
	if (Buffer.byteLength(content, "utf8") <= maxBytes) return [content];
	const chunks: string[] = [];
	let current = "";
	let currentBytes = 0;
	for (const codePoint of content) {
		const cpBytes = Buffer.byteLength(codePoint, "utf8");
		if (currentBytes + cpBytes > maxBytes && current.length > 0) {
			chunks.push(current);
			current = codePoint;
			currentBytes = cpBytes;
		} else {
			current += codePoint;
			currentBytes += cpBytes;
		}
	}
	if (current.length > 0) chunks.push(current);
	return chunks;
}

/**
 * Write content to a sibling temporary file and atomically rename into place.
 * Small payloads execute in a single shell invocation; large payloads stream in
 * bounded chunks so multi-hundred-KiB edits never fail with E2BIG in containers.
 */
export async function writeExecutorFileAtomic(
	executor: Executor,
	targetPath: string,
	content: string,
	signal?: AbortSignal,
): Promise<void> {
	const slashIndex = targetPath.lastIndexOf("/");
	const dir = slashIndex >= 0 ? targetPath.slice(0, slashIndex) || "/" : ".";
	const base = slashIndex >= 0 ? targetPath.slice(slashIndex + 1) : targetPath;
	const suffix = randomBytes(6).toString("hex");
	const tmpPath = `${dir === "/" ? "" : dir}/.${base}.lc-${suffix}.tmp`;
	const chunks = splitUtf8Chunks(content);

	if (chunks.length === 1) {
		const cmd =
			`mkdir -p ${shellEscape(dir)} && ` +
			`printf '%s' ${shellEscape(chunks[0])} > ${shellEscape(tmpPath)} && ` +
			`mv -f ${shellEscape(tmpPath)} ${shellEscape(targetPath)}`;
		const result = await executor.exec(cmd, { signal });
		if (result.code !== 0) {
			await executor.exec(`rm -f ${shellEscape(tmpPath)}`).catch(() => {});
			throw new Error(result.stderr || `Failed to write file: ${targetPath}`);
		}
		return;
	}

	try {
		const firstCmd = `mkdir -p ${shellEscape(dir)} && printf '%s' ${shellEscape(chunks[0])} > ${shellEscape(tmpPath)}`;
		const firstRes = await executor.exec(firstCmd, { signal });
		if (firstRes.code !== 0) {
			throw new Error(firstRes.stderr || `Failed to initialize temporary file for: ${targetPath}`);
		}
		for (let i = 1; i < chunks.length; i++) {
			const appendRes = await executor.exec(`printf '%s' ${shellEscape(chunks[i])} >> ${shellEscape(tmpPath)}`, {
				signal,
			});
			if (appendRes.code !== 0) {
				throw new Error(appendRes.stderr || `Failed to append chunk ${i + 1}/${chunks.length} for: ${targetPath}`);
			}
		}
		const commitRes = await executor.exec(`mv -f ${shellEscape(tmpPath)} ${shellEscape(targetPath)}`, { signal });
		if (commitRes.code !== 0) {
			throw new Error(commitRes.stderr || `Failed to commit file: ${targetPath}`);
		}
	} catch (error) {
		await executor.exec(`rm -f ${shellEscape(tmpPath)}`).catch(() => {});
		throw error;
	}
}
