import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";

export const INDEX_BYTE_BUDGET = 4 * 1024;
export const INDEX_CHAR_BUDGET = 1_800;
const MAX_MEMORY_FILE_BYTES = 512 * 1024;

const MARKDOWN_LINK_RE = /\[[^\]\n]+\]\(([^()\n]+)\)/g;
const CONFLICT_MARKER_RE = /^(?:<{7}|={7}|>{7})(?:\s|$)/m;
const FACT_ID_RE = /\[id:\s*([A-Za-z0-9_.:-]+)\]/i;
const SUPERSEDES_RE = /\[supersedes:\s*([A-Za-z0-9_.:-]+)\]/i;

export interface MemoryScopeConfig {
	workspaceHostDir: string;
	channelDir: string;
	channelId: string;
	visibleWorkspaceRoot: string;
	channelIsolated: boolean;
}

export interface ScopedMemoryFile {
	/** Normalized POSIX path relative to workspace root (e.g. "MEMORY.md", ".shared/memory/a.md", "chan/memory/b.md"). */
	relativePath: string;
	/** Executor-visible path (e.g. "/workspace/chan/memory/b.md" in Docker, or host path in Host mode). */
	visiblePath: string;
	content: string;
	isIndex: boolean;
}

export type MemoryLintFindingKind =
	| "over_byte_budget"
	| "over_char_budget"
	| "duplicate_line"
	| "conflict_marker"
	| "invalid_link"
	| "dangling_link"
	| "orphan_note"
	| "stale_superseded_entry"
	| "forked_supersedes"
	| "cyclic_supersedes";

export interface MemoryLintFinding {
	kind: MemoryLintFindingKind;
	path: string;
	detail?: string;
}

function readSafeRegularMarkdown(hostPath: string): string | undefined {
	try {
		const lstat = lstatSync(hostPath);
		if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.nlink !== 1 || lstat.size > MAX_MEMORY_FILE_BYTES) {
			return undefined;
		}
		const fd = openSync(hostPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const fstat = fstatSync(fd);
			if (
				!fstat.isFile() ||
				fstat.dev !== lstat.dev ||
				fstat.ino !== lstat.ino ||
				fstat.size > MAX_MEMORY_FILE_BYTES
			) {
				return undefined;
			}
			const bytes = readFileSync(fd);
			return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

function walkSafeMarkdownTree(
	hostRoot: string,
	relativePrefix: string,
	visiblePrefix: string,
	out: ScopedMemoryFile[],
): void {
	if (!existsSync(hostRoot)) return;
	let rootStat: ReturnType<typeof lstatSync>;
	try {
		rootStat = lstatSync(hostRoot);
	} catch {
		return;
	}
	if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return;

	const entries = readdirSync(hostRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;
		const childHost = join(hostRoot, entry.name);
		const childRel = `${relativePrefix}/${entry.name}`;
		const childVis = `${visiblePrefix}/${entry.name}`;
		let childStat: ReturnType<typeof lstatSync>;
		try {
			childStat = lstatSync(childHost);
		} catch {
			continue;
		}
		if (childStat.isSymbolicLink()) continue;
		if (childStat.isDirectory()) {
			walkSafeMarkdownTree(childHost, childRel, childVis, out);
		} else if (childStat.isFile() && entry.name.toLowerCase().endsWith(".md")) {
			const content = readSafeRegularMarkdown(childHost);
			if (content !== undefined) {
				out.push({
					relativePath: childRel,
					visiblePath: childVis,
					content,
					isIndex: entry.name === "MEMORY.md" || entry.name === "catalog.md",
				});
			}
		}
	}
}

export function collectScopedMemoryFiles(scope: MemoryScopeConfig): ScopedMemoryFile[] {
	const files: ScopedMemoryFile[] = [];
	const visRoot = scope.visibleWorkspaceRoot.replace(/\/+$/, "");

	if (!scope.channelIsolated) {
		const globalIndexHost = join(scope.workspaceHostDir, "MEMORY.md");
		const globalContent = readSafeRegularMarkdown(globalIndexHost);
		if (globalContent !== undefined) {
			files.push({
				relativePath: "MEMORY.md",
				visiblePath: `${visRoot}/MEMORY.md`,
				content: globalContent,
				isIndex: true,
			});
		}
	}

	walkSafeMarkdownTree(
		join(scope.workspaceHostDir, ".shared", "memory"),
		".shared/memory",
		`${visRoot}/.shared/memory`,
		files,
	);

	const channelIndexHost = join(scope.channelDir, "MEMORY.md");
	const channelContent = readSafeRegularMarkdown(channelIndexHost);
	if (channelContent !== undefined) {
		files.push({
			relativePath: `${scope.channelId}/MEMORY.md`,
			visiblePath: `${visRoot}/${scope.channelId}/MEMORY.md`,
			content: channelContent,
			isIndex: true,
		});
	}

	walkSafeMarkdownTree(
		join(scope.channelDir, "memory"),
		`${scope.channelId}/memory`,
		`${visRoot}/${scope.channelId}/memory`,
		files,
	);

	return files;
}

export function lintMemoryLayout(files: readonly ScopedMemoryFile[]): MemoryLintFinding[] {
	const findings: MemoryLintFinding[] = [];
	const byRelative = new Map<string, ScopedMemoryFile>();
	for (const file of files) byRelative.set(file.relativePath, file);

	const roots = new Set<string>();
	const graph = new Map<string, Set<string>>();
	const factLocations = new Map<string, string>();
	const supersedesEdges = new Map<string, { childId: string; parentId: string; path: string }>();
	const supersededByCount = new Map<string, number>();

	for (const file of files) {
		const base = posix.basename(file.relativePath);
		if (base === "MEMORY.md") {
			roots.add(file.relativePath);
			const byteLen = Buffer.byteLength(file.content, "utf8");
			if (byteLen > INDEX_BYTE_BUDGET) {
				findings.push({
					kind: "over_byte_budget",
					path: file.relativePath,
					detail: `${byteLen} bytes > ${INDEX_BYTE_BUDGET} bytes`,
				});
			}
			const charLen = [...file.content].length;
			if (charLen > INDEX_CHAR_BUDGET) {
				findings.push({
					kind: "over_char_budget",
					path: file.relativePath,
					detail: `${charLen} chars > ${INDEX_CHAR_BUDGET} chars`,
				});
			}
		}

		if (CONFLICT_MARKER_RE.test(file.content)) {
			findings.push({ kind: "conflict_marker", path: file.relativePath });
		}

		const bulletCounts = new Map<string, number>();
		for (const rawLine of file.content.split(/\r?\n/)) {
			const trimmed = rawLine.trim();
			if (trimmed.startsWith("- ") && !/\[[^\]\n]+\]\(([^()\n]+)\)/.test(trimmed)) {
				bulletCounts.set(trimmed, (bulletCounts.get(trimmed) ?? 0) + 1);
			}
			const idMatch = FACT_ID_RE.exec(rawLine);
			const supMatch = SUPERSEDES_RE.exec(rawLine);
			if (idMatch) {
				factLocations.set(idMatch[1], file.relativePath);
			}
			if (supMatch) {
				const parentId = supMatch[1];
				const childId = idMatch?.[1] ?? `${file.relativePath}:${trimmed.slice(0, 32)}`;
				supersedesEdges.set(childId, { childId, parentId, path: file.relativePath });
				supersededByCount.set(parentId, (supersededByCount.get(parentId) ?? 0) + 1);
			}
		}

		let duplicateCount = 0;
		for (const count of bulletCounts.values()) {
			if (count > 1) duplicateCount += count - 1;
		}
		if (duplicateCount > 0) {
			findings.push({
				kind: "duplicate_line",
				path: file.relativePath,
				detail: `${duplicateCount} duplicate bullet line(s)`,
			});
		}

		for (const match of file.content.matchAll(MARKDOWN_LINK_RE)) {
			const rawTarget = match[1].split("#", 1)[0].trim();
			let decoded = rawTarget;
			try {
				decoded = decodeURIComponent(rawTarget);
			} catch {
				// Keep rawTarget on malformed percent encoding
			}
			if (!decoded || decoded.includes("://") || !decoded.toLowerCase().endsWith(".md")) continue;
			const joined = posix.normalize(posix.join(dirname(file.relativePath), decoded));
			const sourceTop = file.relativePath.includes("/") ? file.relativePath.split("/")[0] : "";
			const escapesChannelScope =
				Boolean(sourceTop) &&
				sourceTop !== ".shared" &&
				joined !== "MEMORY.md" &&
				!joined.startsWith(".shared/") &&
				!joined.startsWith(`${sourceTop}/`);
			if (
				decoded.startsWith("/") ||
				decoded.includes("\\") ||
				joined === ".." ||
				joined.startsWith("../") ||
				escapesChannelScope
			) {
				findings.push({ kind: "invalid_link", path: file.relativePath, detail: decoded });
			} else if (!byRelative.has(joined)) {
				findings.push({ kind: "dangling_link", path: file.relativePath, detail: joined });
			} else {
				const edges = graph.get(file.relativePath) ?? new Set<string>();
				edges.add(joined);
				graph.set(file.relativePath, edges);
			}
		}
	}

	// Check reachability of topical notes when an index exists in the same scope
	const reachable = new Set<string>();
	const stack = [...roots];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (reachable.has(current)) continue;
		reachable.add(current);
		for (const target of graph.get(current) ?? []) {
			if (!reachable.has(target)) stack.push(target);
		}
	}
	for (const file of files) {
		if (file.isIndex) continue;
		const scopeIndex = file.relativePath.startsWith(".shared/")
			? "MEMORY.md"
			: `${file.relativePath.split("/")[0]}/MEMORY.md`;
		if (roots.has(scopeIndex) && !reachable.has(file.relativePath)) {
			findings.push({ kind: "orphan_note", path: file.relativePath, detail: `not linked from ${scopeIndex}` });
		}
	}

	// Validate supersedes revision chains (single active truth, no forks, no cycles)
	for (const [parentId, count] of supersededByCount.entries()) {
		if (count > 1) {
			findings.push({
				kind: "forked_supersedes",
				path: factLocations.get(parentId) ?? "MEMORY.md",
				detail: `fact ${parentId} superseded ${count} times`,
			});
		}
	}
	for (const edge of supersedesEdges.values()) {
		const staleLocation = factLocations.get(edge.parentId);
		if (staleLocation) {
			findings.push({
				kind: "stale_superseded_entry",
				path: staleLocation,
				detail: `superseded entry [id: ${edge.parentId}] still active (replaced by ${edge.childId} in ${edge.path})`,
			});
		}
		// Cycle detection
		const visited = new Set<string>([edge.childId]);
		let cursor: string | undefined = edge.parentId;
		while (cursor) {
			if (visited.has(cursor)) {
				findings.push({
					kind: "cyclic_supersedes",
					path: edge.path,
					detail: `cycle involving ${edge.childId}`,
				});
				break;
			}
			visited.add(cursor);
			cursor = supersedesEdges.get(cursor)?.parentId;
		}
	}

	return findings;
}

const memoryLintSchema = Type.Object({
	label: Type.String({ description: "Brief description of why memory layout verification is run (shown to user)" }),
});

export function createMemoryLintTool(
	scope: MemoryScopeConfig,
): AgentTool<typeof memoryLintSchema> & { capabilities: readonly ["fs:read"] } {
	return {
		name: "memory_lint",
		label: "memory_lint",
		description:
			"Deterministically check standing MEMORY.md indexes and topical memory notes for 4 KiB / 1800-char budgets, broken or escaping links, orphan notes, duplicate rules, conflict markers, and stale [supersedes: ...] entries.",
		capabilities: ["fs:read"],
		parameters: memoryLintSchema,
		execute: async () => {
			const files = collectScopedMemoryFiles(scope);
			const findings = lintMemoryLayout(files);
			if (findings.length === 0) {
				return {
					content: [
						{
							type: "text",
							text: `Memory layout OK (${files.length} Markdown file(s) checked; no budget, link, orphan, or supersedes issues).`,
						},
					],
					details: { filesChecked: files.length, findings: [] },
				};
			}
			const reportLines = findings.map((f) => `- [${f.kind}] ${f.path}${f.detail ? `: ${f.detail}` : ""}`);
			return {
				content: [
					{
						type: "text",
						text: `Memory layout has ${findings.length} finding(s):\n${reportLines.join("\n")}`,
					},
				],
				details: { filesChecked: files.length, findings },
			};
		},
	};
}
