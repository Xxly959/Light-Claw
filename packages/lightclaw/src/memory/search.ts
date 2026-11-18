import { posix } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { collectScopedMemoryFiles, type MemoryScopeConfig, type ScopedMemoryFile } from "./layout-lint.js";

const SEARCH_COLLECTION_CAP = 1_024;
const INDEX_BASENAMES = new Set(["MEMORY.md", "catalog.md"]);

export interface MemorySearchHit {
	relativePath: string;
	visiblePath: string;
	lineNumber: number;
	excerpt: string;
	structural: boolean;
}

export class MemoryRetrievalTracker {
	private readonly hitVisiblePaths: string[] = [];
	private readonly openedNormalized = new Set<string>();
	readonly searches: Array<{ query: string; hits: string[] }> = [];
	guardFired = false;
	forcedReads: string[] = [];

	constructor(
		private readonly visibleWorkspaceRoot: string,
		private readonly channelId: string,
	) {}

	reset(): void {
		this.hitVisiblePaths.length = 0;
		this.openedNormalized.clear();
		this.searches.length = 0;
		this.guardFired = false;
		this.forcedReads = [];
	}

	private normalizeKey(rawPath: string): string {
		const trimmed = rawPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
		const root = this.visibleWorkspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
		if (trimmed.startsWith(`${root}/`)) {
			return posix.normalize(trimmed.slice(root.length + 1));
		}
		const clean = posix.normalize(trimmed.replace(/^\.\//, ""));
		if (clean.startsWith("memory/")) {
			return `${this.channelId}/${clean}`;
		}
		return clean;
	}

	recordSearchHit(visiblePath: string): void {
		const base = posix.basename(visiblePath);
		if (INDEX_BASENAMES.has(base)) return;
		if (!this.hitVisiblePaths.includes(visiblePath)) {
			this.hitVisiblePaths.push(visiblePath);
		}
	}

	recordReadPath(path: string): void {
		this.openedNormalized.add(this.normalizeKey(path));
	}

	unopenedLeads(limit = 3): string[] {
		const leads: string[] = [];
		for (const visiblePath of this.hitVisiblePaths) {
			if (!this.openedNormalized.has(this.normalizeKey(visiblePath))) {
				leads.push(visiblePath);
				if (leads.length >= limit) break;
			}
		}
		return leads;
	}
}

function isStructuralLine(line: string): boolean {
	return /^\s*#/.test(line) || /\[[^\]]*\]\([^)]*\)/.test(line);
}

export function searchScopedMemoryFiles(
	files: readonly ScopedMemoryFile[],
	rawQuery: string,
	limit = 6,
): MemorySearchHit[] {
	const query = rawQuery.trim().toLowerCase();
	if (!query || /[\r\n]/.test(query)) {
		throw new Error("memory_search requires a non-empty single-line query");
	}
	const boundedLimit = Math.max(1, Math.min(12, Math.trunc(limit)));
	const collected: Array<MemorySearchHit & { matchStart: number }> = [];

	const collectPass = (matcher: (lowerLine: string) => number) => {
		for (const file of files) {
			const lines = file.content.split(/\r?\n/);
			for (let idx = 0; idx < lines.length; idx++) {
				const line = lines[idx];
				const start = matcher(line.toLowerCase());
				if (start < 0) continue;
				const excerptStart = Math.max(0, start - 48);
				const excerpt = line.slice(excerptStart, start + 160).trim();
				collected.push({
					relativePath: file.relativePath,
					visiblePath: file.visiblePath,
					lineNumber: idx + 1,
					excerpt,
					structural: isStructuralLine(line),
					matchStart: start,
				});
				if (collected.length >= SEARCH_COLLECTION_CAP) return;
			}
		}
	};

	// Pass 1: exact case-insensitive substring match
	collectPass((lowerLine) => lowerLine.indexOf(query));

	// Pass 2: multi-term fallback when query has multiple tokens and exact substring found nothing
	if (collected.length === 0) {
		const terms = query.split(/\s+/).filter((t) => t.length >= 2);
		if (terms.length > 1) {
			collectPass((lowerLine) => (terms.every((t) => lowerLine.includes(t)) ? lowerLine.indexOf(terms[0]) : -1));
		}
	}

	const selected: MemorySearchHit[] = [];
	const appendRoundRobinTier = (tierHits: ReadonlyArray<MemorySearchHit & { matchStart: number }>) => {
		const queues = new Map<string, Array<MemorySearchHit & { matchStart: number }>>();
		for (const hit of tierHits) {
			const existing = queues.get(hit.visiblePath);
			if (existing) existing.push(hit);
			else queues.set(hit.visiblePath, [hit]);
		}
		while (selected.length < boundedLimit && queues.size > 0) {
			for (const [fileKey, queue] of queues) {
				const next = queue.shift();
				if (next) {
					selected.push({
						relativePath: next.relativePath,
						visiblePath: next.visiblePath,
						lineNumber: next.lineNumber,
						excerpt: next.excerpt,
						structural: next.structural,
					});
				}
				if (queue.length === 0) queues.delete(fileKey);
				if (selected.length >= boundedLimit) break;
			}
		}
	};

	// Tier 1: diversify substantive content lines across files; Tier 2: fill remaining slots with headings/links.
	appendRoundRobinTier(collected.filter((hit) => !hit.structural));
	if (selected.length < boundedLimit) {
		appendRoundRobinTier(collected.filter((hit) => hit.structural));
	}

	return selected;
}

const memorySearchSchema = Type.Object({
	label: Type.String({ description: "Brief description of what memory detail you are searching for (shown to user)" }),
	query: Type.String({
		minLength: 1,
		maxLength: 120,
		description: "Case-insensitive literal term or keywords to search across memory indexes and topical notes",
	}),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 12,
			description: "Maximum hits to return (default 6)",
		}),
	),
});

export function createMemorySearchTool(
	scope: MemoryScopeConfig,
	tracker?: MemoryRetrievalTracker,
): AgentTool<typeof memorySearchSchema> & { capabilities: readonly ["fs:read"] } {
	return {
		name: "memory_search",
		label: "memory_search",
		description:
			"Search standing MEMORY.md indexes and topical Markdown notes in this channel and shared memory. Ranks note content lines ahead of headings/index links and diversifies across files. Open relevant matched notes with `read` before concluding a detail is unrecorded.",
		capabilities: ["fs:read"],
		parameters: memorySearchSchema,
		execute: async (_id, args, signal) => {
			signal?.throwIfAborted();
			const files = collectScopedMemoryFiles(scope);
			const hits = searchScopedMemoryFiles(files, args.query, args.limit ?? 6);
			const hitLocations: string[] = [];
			for (const hit of hits) {
				tracker?.recordSearchHit(hit.visiblePath);
				hitLocations.push(`${hit.visiblePath}:${hit.lineNumber}`);
			}
			tracker?.searches.push({ query: args.query, hits: hitLocations });

			if (hits.length === 0) {
				return {
					content: [{ type: "text", text: "No matches found in workspace or channel memory." }],
					details: { hitCount: 0, hits: [] },
				};
			}

			const formatted = hits.map((hit) => `${hit.visiblePath}:${hit.lineNumber}: ${hit.excerpt}`).join("\n");
			return {
				content: [{ type: "text", text: formatted }],
				details: { hitCount: hits.length, hits },
			};
		},
	};
}
