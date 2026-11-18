import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadSkillsFromDir, type Skill } from "@mariozechner/pi-coding-agent";
import * as log from "./log.js";

export const MEMORY_INDEX_BYTES = 4 * 1024;
const MAX_PRIORITY_SCAN_BYTES = 64 * 1024;
const PRIORITY_MEMORY_LINE_RE = /^\s*-\s*\[(?:rule|priority:\s*high|supersedes:)/i;

function packPriorityMemoryLines(fullText: string, defaultContent: string): string {
	const lines = fullText.split(/\r?\n/);
	const heading = lines[0]?.startsWith("#") ? lines[0] : undefined;
	const startIdx = heading !== undefined ? 1 : 0;
	const priorityLines: string[] = [];
	const regularLines: string[] = [];
	for (let idx = startIdx; idx < lines.length; idx++) {
		const line = lines[idx];
		if (PRIORITY_MEMORY_LINE_RE.test(line)) priorityLines.push(line);
		else regularLines.push(line);
	}
	if (priorityLines.length === 0) return defaultContent;

	const ordered = [...(heading !== undefined ? [heading] : []), ...priorityLines, ...regularLines];
	const selected: string[] = [];
	let usedBytes = 0;
	for (const line of ordered) {
		const lineBytes = Buffer.byteLength(line, "utf8");
		const sepBytes = selected.length > 0 ? 1 : 0;
		if (usedBytes + sepBytes + lineBytes > MEMORY_INDEX_BYTES) continue;
		selected.push(line);
		usedBytes += sepBytes + lineBytes;
	}
	return selected.join("\n").trim();
}

export function readMemoryIndex(path: string, title: string, overflowHint: string): string | undefined {
	try {
		// The host reads these files, so a channel symlink must not redirect this read.
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			if (!fstatSync(fd).isFile()) throw new Error("Expected a regular file");
			const buffer = Buffer.alloc(MEMORY_INDEX_BYTES + 1);
			let size = 0;
			while (size < buffer.length) {
				const bytes = readSync(fd, buffer, size, buffer.length - size, null);
				if (bytes === 0) break;
				size += bytes;
			}
			const overflow = size > MEMORY_INDEX_BYTES;
			// Keep complete UTF-8 lines even when the byte limit splits a character.
			const end = overflow ? buffer.lastIndexOf(0x0a, MEMORY_INDEX_BYTES - 1) + 1 : size;
			const decoder = new TextDecoder("utf-8", { fatal: true });
			let content = decoder.decode(buffer.subarray(0, end)).trim();
			if (overflow) {
				try {
					const scanBuffer = Buffer.alloc(MAX_PRIORITY_SCAN_BYTES + 1);
					buffer.copy(scanBuffer, 0, 0, size);
					let scanSize = size;
					while (scanSize < scanBuffer.length) {
						const bytes = readSync(fd, scanBuffer, scanSize, scanBuffer.length - scanSize, null);
						if (bytes === 0) break;
						scanSize += bytes;
					}
					const scanEnd =
						scanSize > MAX_PRIORITY_SCAN_BYTES
							? scanBuffer.lastIndexOf(0x0a, MAX_PRIORITY_SCAN_BYTES - 1) + 1
							: scanSize;
					if (scanEnd > end) {
						const tailText = decoder.decode(scanBuffer.subarray(end, scanEnd));
						if (tailText.split(/\r?\n/).some((line) => PRIORITY_MEMORY_LINE_RE.test(line))) {
							const fullScanned = decoder.decode(scanBuffer.subarray(0, scanEnd));
							content = packPriorityMemoryLines(fullScanned, content);
						}
					}
				} catch {
					// Keep conservative prefix content if tail contains non-UTF-8 bytes.
				}
			}
			if (!overflow && !content) return undefined;
			const hint = overflow ? `\n[Memory index exceeds 4 KiB. ${overflowHint}]` : "";
			return `### ${title}\n${content}${hint}`;
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			log.logWarning("Failed to read memory index", `${path}: ${error}`);
		}
		return undefined;
	}
}

export function getMemory(channelDir: string, channelIsolated: boolean): string {
	const global = readMemoryIndex(
		join(channelDir, "..", "MEMORY.md"),
		"Global Workspace Memory",
		channelIsolated
			? "Look for relevant shared notes under .shared/memory/ if mounted, or ask the operator to check the full index on the host."
			: "Read the workspace MEMORY.md for the omitted entries if needed.",
	);
	const channel = readMemoryIndex(
		join(channelDir, "MEMORY.md"),
		"Channel-Specific Memory",
		"Read this channel's MEMORY.md for the omitted entries if needed.",
	);
	return [global, channel].filter(Boolean).join("\n\n") || "(no working memory yet)";
}

export function loadLightClawSkills(channelDir: string, workspacePath: string): Skill[] {
	const skillMap = new Map<string, Skill>();
	const hostWorkspacePath = join(channelDir, "..");

	const translatePath = (hostPath: string): string => {
		if (hostPath.startsWith(hostWorkspacePath)) {
			return workspacePath + hostPath.slice(hostWorkspacePath.length);
		}
		return hostPath;
	};

	const workspaceSkillsDir = join(hostWorkspacePath, "skills");
	for (const skill of loadSkillsFromDir({ dir: workspaceSkillsDir, source: "workspace" }).skills) {
		skill.filePath = translatePath(skill.filePath);
		skill.baseDir = translatePath(skill.baseDir);
		skillMap.set(skill.name, skill);
	}

	const channelSkillsDir = join(channelDir, "skills");
	for (const skill of loadSkillsFromDir({ dir: channelSkillsDir, source: "channel" }).skills) {
		skill.filePath = translatePath(skill.filePath);
		skill.baseDir = translatePath(skill.baseDir);
		skillMap.set(skill.name, skill);
	}

	return Array.from(skillMap.values());
}

export async function writeWorkspaceGuide(channelDir: string, content: string, atomic = true): Promise<void> {
	const path = join(channelDir, ".lightclaw-guide.md");
	if (!atomic) {
		await writeFile(path, content, "utf8");
		return;
	}
	const temporaryDir = await mkdtemp(join(channelDir, ".lightclaw-guide-"));
	const temporaryPath = join(temporaryDir, "guide.md");
	try {
		await writeFile(temporaryPath, content, { encoding: "utf8", flag: "wx" });
		// Replace the directory entry itself, even when the previous entry was a symlink.
		await rename(temporaryPath, path);
	} finally {
		await rm(temporaryDir, { recursive: true, force: true });
	}
}
