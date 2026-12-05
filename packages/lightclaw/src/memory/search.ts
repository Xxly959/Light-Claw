import { posix } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import type { SqliteControlStore } from "../storage/sqlite-store.js";
import { type ArchiveSearchHit, hasColdArchive, searchColdArchive } from "./archive-search.js";
import { collectScopedMemoryFiles, type MemoryScopeConfig, type ScopedMemoryFile } from "./layout-lint.js";

const SEARCH_COLLECTION_CAP = 1_024;
const INDEX_BASENAMES = new Set(["MEMORY.md", "catalog.md"]);
const BM25_K1 = 1.5;
const BM25_B = 0.75;
const STOPWORDS = new Set([
	"the",
	"a",
	"an",
	"and",
	"or",
	"but",
	"in",
	"on",
	"at",
	"to",
	"for",
	"of",
	"with",
	"by",
	"is",
	"are",
	"was",
	"were",
	"be",
	"been",
	"being",
	"have",
	"has",
	"had",
	"do",
	"does",
	"did",
	"will",
	"would",
	"could",
	"should",
	"may",
	"might",
	"must",
	"can",
	"this",
	"that",
	"these",
	"those",
	"i",
	"you",
	"he",
	"she",
	"it",
	"we",
	"they",
	"my",
	"your",
	"his",
	"her",
	"its",
	"our",
	"their",
	"what",
	"which",
	"who",
	"whom",
	"whose",
	"where",
	"when",
	"why",
	"how",
	"as",
	"if",
	"from",
	"about",
	"into",
	"than",
	"then",
	"also",
	"just",
	"only",
	"very",
	"some",
	"any",
]);
const SEARCH_TOKEN_RE = /[a-z0-9]+|[\u4e00-\u9fff]+/gi;

export interface MemorySearchHit {
	relativePath: string;
	visiblePath: string;
	lineNumber: number;
	excerpt: string;
	structural: boolean;
	heading?: string;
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

	hasOpenedAnyLead(): boolean {
		return this.hitVisiblePaths.some((visiblePath) => this.openedNormalized.has(this.normalizeKey(visiblePath)));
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

function collapseDoubledTrailingConsonant(stem: string): string {
	if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2] && !/[lsz]$/.test(stem)) {
		return stem.slice(0, -1);
	}
	return stem;
}

/** Deterministic lightweight English stemmer to normalize inflections without external deps. */
function lightStem(word: string): string {
	if (word.length < 4 || /^\d+$/.test(word)) return word;
	let stem = word;
	if (stem.endsWith("ies") && stem.length > 4) stem = `${stem.slice(0, -3)}y`;
	else if (stem.endsWith("ied") && stem.length > 4) stem = `${stem.slice(0, -3)}y`;
	else if (/(?:ss|ch|sh|x|z)es$/.test(stem) && stem.length > 4) stem = stem.slice(0, -2);
	else if (stem.endsWith("ing") && stem.length > 5) stem = collapseDoubledTrailingConsonant(stem.slice(0, -3));
	else if (stem.endsWith("ed") && stem.length > 4) stem = collapseDoubledTrailingConsonant(stem.slice(0, -2));
	else if (stem.endsWith("s") && stem.length > 3 && !/(?:ss|us|is)$/.test(stem)) stem = stem.slice(0, -1);
	if (stem.length >= 4 && stem.endsWith("e") && !stem.endsWith("ee")) stem = stem.slice(0, -1);
	return stem;
}

export function tokenizeText(text: string, dropStopwords = true): { tokens: string[]; rawSurfaces: string[] } {
	const tokens: string[] = [];
	const rawSurfaces: string[] = [];
	const matches = text.toLowerCase().match(SEARCH_TOKEN_RE);
	if (!matches) return { tokens, rawSurfaces };

	for (const seg of matches) {
		if (/^[a-z0-9]+$/.test(seg)) {
			if (dropStopwords && STOPWORDS.has(seg)) continue;
			rawSurfaces.push(seg);
			tokens.push(lightStem(seg));
			continue;
		}
		rawSurfaces.push(seg);
		for (let i = 0; i < seg.length; i++) {
			tokens.push(seg[i]);
			if (i + 1 < seg.length) tokens.push(seg.slice(i, i + 2));
		}
	}
	return { tokens, rawSurfaces };
}

export function tokenizeQuery(query: string): {
	terms: string[];
	checkTerms: string[];
	rawSurfaces: string[];
	hasCjkBigram: boolean;
} {
	let parsed = tokenizeText(query, true);
	if (parsed.tokens.length === 0) parsed = tokenizeText(query, false);
	const checkTerms: string[] = [];
	let hasCjkBigram = false;
	for (const seg of parsed.rawSurfaces) {
		if (/^[a-z0-9]+$/.test(seg)) {
			checkTerms.push(lightStem(seg));
		} else if (seg.length === 1) {
			checkTerms.push(seg);
		} else {
			hasCjkBigram = true;
			for (let i = 0; i + 1 < seg.length; i++) {
				checkTerms.push(seg.slice(i, i + 2));
			}
		}
	}
	return {
		terms: parsed.tokens,
		checkTerms: [...new Set(checkTerms)],
		rawSurfaces: parsed.rawSurfaces,
		hasCjkBigram,
	};
}

function isStructuralLine(line: string): boolean {
	return /^\s*#/.test(line) || /\[[^\]]*\]\([^)]*\)/.test(line);
}

function buildExcerpt(line: string, matchStart: number): string {
	const excerptStart = Math.max(0, matchStart - 48);
	return line.slice(excerptStart, matchStart + 180).trim();
}

function findFirstMatchOffset(
	lowerLine: string,
	rawSurfaces: readonly string[],
	queryTerms: readonly string[],
): number {
	let best = -1;
	for (const surface of rawSurfaces) {
		const idx = lowerLine.indexOf(surface);
		if (idx >= 0 && (best < 0 || idx < best)) best = idx;
	}
	if (best >= 0) return best;
	for (const term of queryTerms) {
		if (term.length < 2) continue;
		const idx = lowerLine.indexOf(term);
		if (idx >= 0 && (best < 0 || idx < best)) best = idx;
	}
	return Math.max(0, best);
}

interface CandidateLine {
	relativePath: string;
	visiblePath: string;
	lineNumber: number;
	line: string;
	lowerLine: string;
	structural: boolean;
	heading?: string;
	lineTokens: string[];
	lineTokenSet: Set<string>;
	headingTokenSet: Set<string>;
	fileTokenSet: Set<string>;
	weightedTf: Map<string, number>;
}

function appendRoundRobin(
	tierHits: ReadonlyArray<MemorySearchHit>,
	selected: MemorySearchHit[],
	seen: Set<string>,
	boundedLimit: number,
): void {
	const queues = new Map<string, MemorySearchHit[]>();
	for (const hit of tierHits) {
		const key = `${hit.visiblePath}:${hit.lineNumber}`;
		if (seen.has(key)) continue;
		const existing = queues.get(hit.visiblePath);
		if (existing) existing.push(hit);
		else queues.set(hit.visiblePath, [hit]);
	}
	while (selected.length < boundedLimit && queues.size > 0) {
		for (const [fileKey, queue] of queues) {
			const next = queue.shift();
			if (next) {
				const key = `${next.visiblePath}:${next.lineNumber}`;
				if (!seen.has(key)) {
					seen.add(key);
					selected.push(next);
				}
			}
			if (queue.length === 0) queues.delete(fileKey);
			if (selected.length >= boundedLimit) break;
		}
	}
}

export interface ScopedMemorySearchResult {
	hits: MemorySearchHit[];
	strongMatch: boolean;
}

export function searchScopedMemoryDetailed(
	files: readonly ScopedMemoryFile[],
	rawQuery: string,
	limit = 6,
): ScopedMemorySearchResult {
	const query = rawQuery.trim().toLowerCase();
	if (!query || /[\r\n]/.test(query)) {
		throw new Error("memory_search requires a non-empty single-line query");
	}
	const boundedLimit = Math.max(1, Math.min(12, Math.trunc(limit)));
	const selected: MemorySearchHit[] = [];
	const seen = new Set<string>();

	const candidates: CandidateLine[] = [];
	const tier1Substantive: MemorySearchHit[] = [];
	const tier1Structural: MemorySearchHit[] = [];

	for (const file of files) {
		const baseStem = posix.basename(file.relativePath, ".md");
		const fileTokens = tokenizeText(baseStem.replace(/[_-]+/g, " "), true).tokens;
		const fileTokenSet = new Set(fileTokens);
		const lines = file.content.split(/\r?\n/);
		let currentHeading: string | undefined;
		let headingTokens: string[] = [];
		let headingTokenSet = new Set<string>();

		for (let idx = 0; idx < lines.length; idx++) {
			const line = lines[idx];
			const trimmed = line.trim();
			const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
			const activeHeading = headingMatch ? undefined : currentHeading;
			const activeHeadingTokens = headingMatch ? [] : headingTokens;
			const activeHeadingTokenSet = headingMatch ? new Set<string>() : headingTokenSet;

			if (trimmed.length > 0) {
				const lowerLine = line.toLowerCase();
				const structural = isStructuralLine(line);
				const exactStart = lowerLine.indexOf(query);
				if (exactStart >= 0 && tier1Substantive.length + tier1Structural.length < SEARCH_COLLECTION_CAP) {
					const hit: MemorySearchHit = {
						relativePath: file.relativePath,
						visiblePath: file.visiblePath,
						lineNumber: idx + 1,
						excerpt: buildExcerpt(line, exactStart),
						structural,
						heading: activeHeading,
					};
					if (structural) tier1Structural.push(hit);
					else tier1Substantive.push(hit);
				}

				const lineTokens = tokenizeText(line, true).tokens;
				const weightedTf = new Map<string, number>();
				for (const tok of lineTokens) weightedTf.set(tok, (weightedTf.get(tok) ?? 0) + 1.0);
				for (const tok of activeHeadingTokens) weightedTf.set(tok, (weightedTf.get(tok) ?? 0) + 0.5);
				for (const tok of fileTokens) weightedTf.set(tok, (weightedTf.get(tok) ?? 0) + 0.35);

				candidates.push({
					relativePath: file.relativePath,
					visiblePath: file.visiblePath,
					lineNumber: idx + 1,
					line,
					lowerLine,
					structural,
					heading: activeHeading,
					lineTokens,
					lineTokenSet: new Set(lineTokens),
					headingTokenSet: activeHeadingTokenSet,
					fileTokenSet,
					weightedTf,
				});
			}

			if (headingMatch) {
				currentHeading = headingMatch[1].trim();
				headingTokens = tokenizeText(currentHeading, true).tokens;
				headingTokenSet = new Set(headingTokens);
			}
		}
	}

	// Tier 1: exact case-insensitive substring match (content lines ahead of headings/links, diversified across files).
	appendRoundRobin(tier1Substantive, selected, seen, boundedLimit);
	if (selected.length < boundedLimit) {
		appendRoundRobin(tier1Structural, selected, seen, boundedLimit);
	}
	if (selected.some((hit) => !hit.structural) || selected.length >= boundedLimit) {
		return {
			hits: selected,
			strongMatch: selected.some((hit) => !hit.structural),
		};
	}

	const parsedQuery = tokenizeQuery(query);
	if (parsedQuery.terms.length === 0) return { hits: selected, strongMatch: false };
	const distinctQueryTerms = [...new Set(parsedQuery.terms)];

	// Tier 2: all query terms present across the line + its active section heading.
	if (parsedQuery.checkTerms.length >= 2) {
		const tier2Substantive: MemorySearchHit[] = [];
		const tier2Structural: MemorySearchHit[] = [];
		for (const cand of candidates) {
			if (seen.has(`${cand.visiblePath}:${cand.lineNumber}`)) continue;
			const matchedAll = parsedQuery.checkTerms.every(
				(term) => cand.lineTokenSet.has(term) || cand.headingTokenSet.has(term),
			);
			if (!matchedAll) continue;
			const start = findFirstMatchOffset(cand.lowerLine, parsedQuery.rawSurfaces, parsedQuery.checkTerms);
			const hit: MemorySearchHit = {
				relativePath: cand.relativePath,
				visiblePath: cand.visiblePath,
				lineNumber: cand.lineNumber,
				excerpt: buildExcerpt(cand.line, start),
				structural: cand.structural,
				heading: cand.heading,
			};
			if (cand.structural) tier2Structural.push(hit);
			else tier2Substantive.push(hit);
		}
		appendRoundRobin(tier2Substantive, selected, seen, boundedLimit);
		if (selected.length < boundedLimit) {
			appendRoundRobin(tier2Structural, selected, seen, boundedLimit);
		}
		if (selected.some((hit) => !hit.structural) || selected.length >= boundedLimit) {
			return {
				hits: selected,
				strongMatch: selected.some((hit) => !hit.structural),
			};
		}
	}

	// Tier 3: Okapi BM25 OR-fallback over remaining lines with light stemming & heading/filename boost.
	const nDocs = Math.max(1, candidates.length);
	const avgdl = Math.max(1, candidates.reduce((sum, c) => sum + Math.max(1, c.lineTokens.length), 0) / nDocs);
	const df = new Map<string, number>();
	for (const term of distinctQueryTerms) {
		let count = 0;
		for (const cand of candidates) {
			if (cand.weightedTf.has(term)) count++;
		}
		df.set(term, count);
	}

	const scoreTier3 = (structuralFilter: boolean): MemorySearchHit[] => {
		const byFile = new Map<string, Array<{ score: number; hit: MemorySearchHit }>>();
		for (const cand of candidates) {
			if (cand.structural !== structuralFilter) continue;
			if (seen.has(`${cand.visiblePath}:${cand.lineNumber}`)) continue;

			let matchedCheckLineOrHeading = 0;
			let matchedHeadingOrFile = 0;
			for (const term of parsedQuery.checkTerms) {
				const onLineOrHeading = cand.lineTokenSet.has(term) || cand.headingTokenSet.has(term);
				if (onLineOrHeading) matchedCheckLineOrHeading++;
				if (cand.headingTokenSet.has(term) || cand.fileTokenSet.has(term)) matchedHeadingOrFile++;
			}
			// Guard against noise: require at least one stemmed/bigram match on line/heading,
			// or >=2 matches spanning heading+filename when only filename hints match.
			if (matchedCheckLineOrHeading === 0 && !(parsedQuery.checkTerms.length >= 2 && matchedHeadingOrFile >= 2)) {
				continue;
			}
			if (parsedQuery.hasCjkBigram && matchedCheckLineOrHeading === 0 && matchedHeadingOrFile < 2) {
				continue;
			}

			const docLen = Math.max(1, cand.lineTokens.length);
			let bm25 = 0;
			let matchedTotalTerms = 0;
			for (const term of distinctQueryTerms) {
				const tf = cand.weightedTf.get(term) ?? 0;
				if (tf <= 0) continue;
				matchedTotalTerms++;
				const nq = df.get(term) ?? 0;
				const idf = Math.log((nDocs - nq + 0.5) / (nq + 0.5) + 1.0);
				const denom = tf + BM25_K1 * (1.0 - BM25_B + BM25_B * (docLen / avgdl));
				bm25 += idf * ((tf * (BM25_K1 + 1.0)) / denom);
			}
			if (bm25 <= 0) continue;

			const coverageBoost = 1 + 0.35 * (matchedTotalTerms / distinctQueryTerms.length);
			const finalScore = bm25 * coverageBoost;
			const start = findFirstMatchOffset(cand.lowerLine, parsedQuery.rawSurfaces, parsedQuery.checkTerms);
			const hit: MemorySearchHit = {
				relativePath: cand.relativePath,
				visiblePath: cand.visiblePath,
				lineNumber: cand.lineNumber,
				excerpt: buildExcerpt(cand.line, start),
				structural: cand.structural,
				heading: cand.heading,
			};
			const list = byFile.get(cand.visiblePath);
			if (list) list.push({ score: finalScore, hit });
			else byFile.set(cand.visiblePath, [{ score: finalScore, hit }]);
		}

		const orderedFiles = [...byFile.entries()]
			.map(([, items]) => items.sort((a, b) => b.score - a.score))
			.sort((a, b) => b[0].score - a[0].score);

		const orderedHits: MemorySearchHit[] = [];
		let idx = 0;
		while (orderedHits.length < boundedLimit * 4) {
			let progressed = false;
			for (const fileItems of orderedFiles) {
				if (idx < fileItems.length) {
					orderedHits.push(fileItems[idx].hit);
					progressed = true;
				}
			}
			if (!progressed) break;
			idx++;
		}
		return orderedHits;
	};

	const tier3Substantive = scoreTier3(false);
	for (const hit of tier3Substantive) {
		if (selected.length >= boundedLimit) break;
		const key = `${hit.visiblePath}:${hit.lineNumber}`;
		if (!seen.has(key)) {
			seen.add(key);
			selected.push(hit);
		}
	}
	if (selected.length < boundedLimit) {
		const tier3Structural = scoreTier3(true);
		for (const hit of tier3Structural) {
			if (selected.length >= boundedLimit) break;
			const key = `${hit.visiblePath}:${hit.lineNumber}`;
			if (!seen.has(key)) {
				seen.add(key);
				selected.push(hit);
			}
		}
	}

	return { hits: selected, strongMatch: false };
}

export function searchScopedMemoryFiles(
	files: readonly ScopedMemoryFile[],
	rawQuery: string,
	limit = 6,
): MemorySearchHit[] {
	return searchScopedMemoryDetailed(files, rawQuery, limit).hits;
}

const memorySearchSchema = Type.Object({
	label: Type.String({ description: "Brief description of what memory detail you are searching for (shown to user)" }),
	query: Type.String({
		minLength: 1,
		maxLength: 120,
		description:
			"Concise keywords (2-4 words recommended) to search across memory indexes, topical notes, and cold archives",
	}),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 12,
			description: "Maximum hits to return (default 6)",
		}),
	),
	source: Type.Optional(
		Type.Union([Type.Literal("auto"), Type.Literal("notes"), Type.Literal("archive"), Type.Literal("all")], {
			description:
				'Where to search: "auto" (default: warm notes first with automatic cold-archive fallback on weak/empty hits), "notes" (Markdown notes only), "archive" (raw channel log/archive only), or "all" (both)',
		}),
	),
});

export function createMemorySearchTool(
	scope: MemoryScopeConfig,
	tracker?: MemoryRetrievalTracker,
	sqliteStore?: SqliteControlStore,
): AgentTool<typeof memorySearchSchema> & { capabilities: readonly ["fs:read"] } {
	return {
		name: "memory_search",
		label: "memory_search",
		description:
			"Search standing MEMORY.md indexes, topical Markdown notes, and lossless cold channel archives using exact match plus BM25 keyword/stemming fallback. Prefer 2-4 concise keywords. Warm notes take precedence for updated facts; open relevant matched notes with `read` before answering or concluding a detail is unrecorded.",
		capabilities: ["fs:read"],
		parameters: memorySearchSchema,
		execute: async (_id, args, signal) => {
			signal?.throwIfAborted();
			const source = args.source ?? "auto";
			const limit = args.limit ?? 6;
			const archiveAvailable = hasColdArchive(scope);

			let hits: MemorySearchHit[] = [];
			let strongMatch = false;
			if (source !== "archive") {
				const files = collectScopedMemoryFiles(scope);
				const warm = searchScopedMemoryDetailed(files, args.query, limit);
				hits = warm.hits;
				strongMatch = warm.strongMatch;
			}

			let archiveHits: ArchiveSearchHit[] = [];
			if (source === "archive") {
				archiveHits = searchColdArchive(scope, args.query, Math.min(8, limit), sqliteStore);
			} else if (source === "all") {
				archiveHits = searchColdArchive(scope, args.query, Math.min(4, limit), sqliteStore);
			} else if (source === "auto" && !strongMatch) {
				archiveHits = searchColdArchive(scope, args.query, Math.min(4, limit), sqliteStore);
			}

			const hitLocations: string[] = [];
			for (const hit of hits) {
				tracker?.recordSearchHit(hit.visiblePath);
				hitLocations.push(`${hit.visiblePath}:${hit.lineNumber}`);
			}
			for (const archHit of archiveHits) {
				hitLocations.push(`archive:${archHit.sourceFile}#${archHit.chunkIndex}`);
			}
			tracker?.searches.push({ query: args.query, hits: hitLocations });

			if (hits.length === 0 && archiveHits.length === 0) {
				const emptyText = archiveAvailable
					? "No matches found in workspace, channel memory, or cold archive."
					: "No matches found in workspace or channel memory.";
				return {
					content: [{ type: "text", text: emptyText }],
					details: { hitCount: 0, hits: [], archiveHits: [] },
				};
			}

			const sections: string[] = [];
			if (hits.length > 0) {
				sections.push(
					hits
						.map(
							(hit) =>
								`${hit.visiblePath}:${hit.lineNumber}${hit.heading && !hit.structural ? ` [${hit.heading}]` : ""}: ${hit.excerpt}`,
						)
						.join("\n"),
				);
			}
			if (archiveHits.length > 0) {
				const archHeading =
					source === "archive"
						? "[Cold Archive (raw channel history)]"
						: "[Cold Archive (fallback — chronological raw history; warm memory notes take precedence for later updates)]";
				sections.push(
					`${archHeading}\n${archiveHits
						.map((a) => `[archive:${a.sourceFile}#${a.chunkIndex} | ${a.startHeader}] ${a.excerpt}`)
						.join("\n")}`,
				);
			} else if (source === "auto" && strongMatch && archiveAvailable) {
				sections.push(
					'[Cold archive available: call memory_search with source="archive" if verbatim historical quotes or omitted details are needed.]',
				);
			}

			return {
				content: [{ type: "text", text: sections.join("\n\n") }],
				details: { hitCount: hits.length + archiveHits.length, hits, archiveHits },
			};
		},
	};
}
