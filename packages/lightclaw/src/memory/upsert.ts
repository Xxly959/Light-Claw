import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import {
	collectScopedMemoryFiles,
	INDEX_BYTE_BUDGET,
	INDEX_CHAR_BUDGET,
	lintMemoryLayout,
	type MemoryLintFinding,
	type MemoryScopeConfig,
} from "./layout-lint.js";

const SAFE_TOPIC_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]+$/;
const MAX_NOTE_BYTES = 512 * 1024;
const PRIORITY_OR_RULE_RE = /^\s*-\s*\[(?:rule|priority:\s*high|supersedes:[^\]]+)\]/i;
const TOPIC_LINK_RE = /^\s*-\s*\[([^\]]+)\]\((memory\/([^()\n]+\.md))\)/i;
const ID_TAG_RE = /\[id:\s*([A-Za-z0-9_.:-]+)\]/i;
const ANY_FACT_TAGS_RE = /\s*\[(?:id|supersedes|rule|priority):\s*[^\]\n]+\]/gi;

export interface MemoryUpsertRule {
	id?: string;
	text: string;
	priority?: "rule" | "high";
	supersedes?: string;
	remove?: boolean;
}

export interface MemoryUpsertEntry {
	topic: string;
	topicTitle?: string;
	section?: string;
	id?: string;
	key?: string;
	value: string;
	date?: string;
	supersedes?: string;
	archivePrevious?: boolean;
}

export interface MemoryUpsertInput {
	label: string;
	rules?: MemoryUpsertRule[];
	entries?: MemoryUpsertEntry[];
}

export interface MemoryUpsertSummary {
	updatedFiles: string[];
	rulesAdded: number;
	rulesUpdated: number;
	rulesRemoved: number;
	entriesAdded: number;
	entriesOverwritten: number;
	deduplicated: number;
	overflowedToNotes: number;
	indexBytes: number;
	indexChars: number;
	lintFindings: MemoryLintFinding[];
}

export function normalizeTopicSlug(raw: string): string {
	let cleaned = raw.trim().replace(/\\/g, "/");
	cleaned = cleaned.replace(/^\.\//, "");
	if (cleaned.startsWith("memory/")) cleaned = cleaned.slice("memory/".length);
	if (cleaned.toLowerCase().endsWith(".md")) cleaned = cleaned.slice(0, -3);
	if (cleaned.includes("..") || cleaned.includes("/")) {
		throw new Error(`Invalid memory topic slug "${raw}": must match [a-z0-9][a-z0-9_-]{0,63}`);
	}
	cleaned = cleaned.replace(/\s+/g, "-").toLowerCase();
	if (!SAFE_TOPIC_SLUG_RE.test(cleaned)) {
		throw new Error(`Invalid memory topic slug "${raw}": must match [a-z0-9][a-z0-9_-]{0,63}`);
	}
	return cleaned;
}

function sanitizeId(raw: string | undefined, label: string): string | undefined {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (!SAFE_ID_RE.test(trimmed)) {
		throw new Error(`Invalid ${label} "${raw}": allowed characters are [A-Za-z0-9_.:-]`);
	}
	return trimmed;
}

function assertSafeDir(dirPath: string): void {
	if (!existsSync(dirPath)) {
		mkdirSync(dirPath, { recursive: true, mode: 0o700 });
	}
	const stat = lstatSync(dirPath);
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new Error(`Memory directory must be a non-symlink directory: ${dirPath}`);
	}
}

function readRegularUtf8IfExists(hostPath: string): string | undefined {
	if (!existsSync(hostPath)) return undefined;
	const lst = lstatSync(hostPath);
	if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1 || lst.size > MAX_NOTE_BYTES) {
		throw new Error(`Unsafe or oversized memory file: ${hostPath}`);
	}
	const fd = openSync(hostPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const fst = fstatSync(fd);
		if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino || fst.size > MAX_NOTE_BYTES) {
			throw new Error(`Memory file changed or unsafe during read: ${hostPath}`);
		}
		return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
	} finally {
		closeSync(fd);
	}
}

function writeFileAtomicSafe(hostPath: string, content: string): void {
	const parent = dirname(hostPath);
	assertSafeDir(parent);
	if (existsSync(hostPath)) {
		const lst = lstatSync(hostPath);
		if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1) {
			throw new Error(`Refusing to overwrite symlink or hardlinked memory file: ${hostPath}`);
		}
	}
	const tmpDir = mkdtempSync(join(parent, ".lc-mem-"));
	const tmpPath = join(tmpDir, "note.tmp");
	try {
		writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
		renameSync(tmpPath, hostPath);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

function stripFactTags(line: string): string {
	return line
		.replace(ANY_FACT_TAGS_RE, "")
		.replace(/\s{2,}/g, " ")
		.trim();
}

function normalizeTextForMatch(line: string): string {
	return stripFactTags(line)
		.replace(/^\s*-\s*/, "")
		.trim()
		.toLowerCase();
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function lineMatchesEntryKey(line: string, normalizedKey: string): boolean {
	const escaped = escapeRegExp(normalizedKey);
	const boldPattern = new RegExp(`^\\s*-\\s*(?:\\[[^\\]]+\\]\\s*)*\\*\\*${escaped}\\*\\*\\s*(?:[:—–-]|$)`, "i");
	if (boldPattern.test(line)) return true;
	const plainPattern = new RegExp(`^\\s*-\\s*(?:\\[[^\\]]+\\]\\s*)*${escaped}\\s*(?::|—|–)`, "i");
	return plainPattern.test(line);
}

function formatEntryBullet(entry: MemoryUpsertEntry, cleanId: string | undefined): string {
	const idPrefix = cleanId ? `[id: ${cleanId}] ` : "";
	const val = entry.value.replace(/\r?\n/g, " ").trim();
	if (!val) throw new Error(`Entry value cannot be empty (topic=${entry.topic})`);
	const keyPart = entry.key?.trim() ? `**${entry.key.trim()}**: ${val}` : val;
	const datePart = entry.date?.trim() ? ` (${entry.date.trim()})` : "";
	return `- ${idPrefix}${keyPart}${datePart}`;
}

function splitActiveAndSuperseded(content: string): { activeLines: string[]; supersededLines: string[] } {
	const lines = content.split(/\r?\n/);
	const supIdx = lines.findIndex((line) => /^\s*##\s+Superseded History\b/i.test(line));
	if (supIdx < 0) {
		return { activeLines: lines, supersededLines: [] };
	}
	const activeLines = lines.slice(0, supIdx);
	while (activeLines.length > 0 && activeLines[activeLines.length - 1].trim() === "") {
		activeLines.pop();
	}
	const supersededLines = lines
		.slice(supIdx + 1)
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	return { activeLines, supersededLines };
}

function renderTopicNote(activeLines: readonly string[], supersededLines: readonly string[]): string {
	const cleanActive = [...activeLines];
	while (cleanActive.length > 0 && cleanActive[cleanActive.length - 1].trim() === "") {
		cleanActive.pop();
	}
	const parts = [cleanActive.join("\n")];
	if (supersededLines.length > 0) {
		const seenSup = new Set<string>();
		const uniqueSup: string[] = [];
		for (const line of supersededLines) {
			const normalized = line.trim();
			if (!normalized || seenSup.has(normalized)) continue;
			seenSup.add(normalized);
			uniqueSup.push(normalized);
		}
		if (uniqueSup.length > 0) {
			parts.push("", "## Superseded History", ...uniqueSup);
		}
	}
	return `${parts.join("\n")}\n`;
}

function upsertTopicNote(
	notePath: string,
	slug: string,
	entries: readonly MemoryUpsertEntry[],
): { added: number; overwritten: number; deduplicated: number; changed: boolean } {
	const existing = readRegularUtf8IfExists(notePath);
	const preferredTitle = entries.find((e) => e.topicTitle?.trim())?.topicTitle?.trim();
	const initial = existing ?? `# ${preferredTitle ?? slug}\n`;
	const { activeLines, supersededLines } = splitActiveAndSuperseded(initial);
	if (activeLines.length === 0) activeLines.push(`# ${preferredTitle ?? slug}`);

	let added = 0;
	let overwritten = 0;
	let deduplicated = 0;

	for (const entry of entries) {
		const cleanId = sanitizeId(entry.id, "entry.id");
		const cleanSupersedes = sanitizeId(entry.supersedes, "entry.supersedes");
		const formatted = formatEntryBullet(entry, cleanId);
		const normalizedFormatted = normalizeTextForMatch(formatted);
		const normalizedKey = entry.key?.trim();

		let matchIdx = -1;
		if (cleanId) {
			matchIdx = activeLines.findIndex((line) => ID_TAG_RE.exec(line)?.[1] === cleanId);
		}
		if (matchIdx < 0 && cleanSupersedes) {
			matchIdx = activeLines.findIndex((line) => ID_TAG_RE.exec(line)?.[1] === cleanSupersedes);
		}
		if (matchIdx < 0 && normalizedKey) {
			matchIdx = activeLines.findIndex((line) => lineMatchesEntryKey(line, normalizedKey));
		}
		if (matchIdx < 0) {
			matchIdx = activeLines.findIndex(
				(line) => line.trim().startsWith("- ") && normalizeTextForMatch(line) === normalizedFormatted,
			);
		}

		if (matchIdx >= 0) {
			const previous = activeLines[matchIdx];
			if (previous.trim() === formatted.trim()) {
				deduplicated++;
				continue;
			}
			activeLines[matchIdx] = formatted;
			overwritten++;
			if (entry.archivePrevious !== false) {
				const cleanedPrev = stripFactTags(previous);
				if (cleanedPrev && normalizeTextForMatch(cleanedPrev) !== normalizedFormatted) {
					supersededLines.push(cleanedPrev.startsWith("- ") ? cleanedPrev : `- ${cleanedPrev}`);
				}
			}
		} else {
			const sectionName = entry.section?.trim();
			if (sectionName) {
				const secHeaderRe = new RegExp(`^\\s*##\\s+${escapeRegExp(sectionName)}\\s*$`, "i");
				const secIdx = activeLines.findIndex((line) => secHeaderRe.test(line));
				if (secIdx >= 0) {
					let insertIdx = secIdx + 1;
					while (insertIdx < activeLines.length && !/^\s*#{1,2}\s+/.test(activeLines[insertIdx])) {
						insertIdx++;
					}
					activeLines.splice(insertIdx, 0, formatted);
				} else {
					if (activeLines.length > 0 && activeLines[activeLines.length - 1].trim() !== "") {
						activeLines.push("");
					}
					activeLines.push(`## ${sectionName}`, formatted);
				}
			} else {
				activeLines.push(formatted);
			}
			added++;
		}
	}

	// Deduplicate identical non-link bullet lines in active body while preserving order.
	const seenBullets = new Set<string>();
	const dedupedActive: string[] = [];
	for (const line of activeLines) {
		const trimmed = line.trim();
		if (trimmed.startsWith("- ") && !/\[[^\]\n]+\]\([^()\n]+\)/.test(trimmed)) {
			if (seenBullets.has(trimmed)) {
				deduplicated++;
				continue;
			}
			seenBullets.add(trimmed);
		}
		dedupedActive.push(line);
	}

	const nextContent = renderTopicNote(dedupedActive, supersededLines);
	const changed = existing !== nextContent;
	if (changed) {
		writeFileAtomicSafe(notePath, nextContent);
	}
	return { added, overwritten, deduplicated, changed };
}

function readNoteHeading(notePath: string, fallbackSlug: string): string {
	const content = readRegularUtf8IfExists(notePath);
	if (!content) return fallbackSlug;
	for (const line of content.split(/\r?\n/)) {
		const match = /^\s*#\s+(.+)$/.exec(line);
		if (match) return match[1].trim();
	}
	return fallbackSlug;
}

function indexSizeWithinBudget(text: string): boolean {
	return Buffer.byteLength(text, "utf8") <= INDEX_BYTE_BUDGET && [...text].length <= INDEX_CHAR_BUDGET;
}

function buildRuleLine(rule: MemoryUpsertRule, cleanId: string | undefined): string {
	const prefix = rule.priority === "high" ? "[priority: high]" : "[rule]";
	const idPart = cleanId ? ` [id: ${cleanId}]` : "";
	const body = rule.text.replace(/\r?\n/g, " ").trim();
	if (!body) throw new Error("Rule text cannot be empty unless remove=true");
	return `- ${prefix}${idPart} ${body}`;
}

function appendOverflowBullets(memoryDir: string, bullets: readonly string[]): number {
	if (bullets.length === 0) return 0;
	const overflowPath = join(memoryDir, "overflow-notes.md");
	const existing = readRegularUtf8IfExists(overflowPath);
	const lines = (existing ?? "# Overflow Notes\n").split(/\r?\n/);
	while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
	if (lines.length === 0) lines.push("# Overflow Notes");
	const existingSet = new Set(lines.map((l) => l.trim()));
	let added = 0;
	for (const bullet of bullets) {
		const cleaned = stripFactTags(bullet);
		const normalized = cleaned.startsWith("- ") ? cleaned : `- ${cleaned}`;
		if (!existingSet.has(normalized)) {
			lines.push(normalized);
			existingSet.add(normalized);
			added++;
		}
	}
	writeFileAtomicSafe(overflowPath, `${lines.join("\n")}\n`);
	return added;
}

function formatMemoryIndex(
	heading: string,
	ruleLines: readonly string[],
	topicLinks: readonly string[],
	regularLines: readonly string[],
): string {
	const sections: string[] = [heading];
	if (ruleLines.length > 0) {
		sections.push("", "## Standing Rules", ...ruleLines);
	}
	if (topicLinks.length > 0) {
		sections.push("", "## Topic Notes", ...topicLinks);
	}
	if (regularLines.length > 0) {
		sections.push("", "## Notes", ...regularLines);
	}
	return `${sections.join("\n")}\n`;
}

function updateAndCompactIndex(
	scope: MemoryScopeConfig,
	rules: readonly MemoryUpsertRule[],
	preferredTitles: ReadonlyMap<string, string>,
): {
	rulesAdded: number;
	rulesUpdated: number;
	rulesRemoved: number;
	deduplicated: number;
	overflowedToNotes: number;
	indexChanged: boolean;
	overflowChanged: boolean;
} {
	const indexPath = join(scope.channelDir, "MEMORY.md");
	const memoryDir = join(scope.channelDir, "memory");
	assertSafeDir(memoryDir);

	const existing = readRegularUtf8IfExists(indexPath);
	let heading = "# Channel Memory";
	const ruleLines: string[] = [];
	const topicLinksByRel = new Map<string, string>();
	const regularLines: string[] = [];

	if (existing) {
		let seenHeading = false;
		for (const rawLine of existing.split(/\r?\n/)) {
			const trimmed = rawLine.trim();
			if (!trimmed) continue;
			if (!seenHeading && /^#\s+/.test(trimmed)) {
				heading = trimmed;
				seenHeading = true;
				continue;
			}
			if (/^#{1,6}\s+/.test(trimmed)) continue;
			const linkMatch = TOPIC_LINK_RE.exec(trimmed);
			if (linkMatch) {
				topicLinksByRel.set(linkMatch[2].toLowerCase(), trimmed);
				continue;
			}
			if (PRIORITY_OR_RULE_RE.test(trimmed)) {
				ruleLines.push(trimmed);
				continue;
			}
			regularLines.push(trimmed.startsWith("- ") ? trimmed : `- ${trimmed}`);
		}
	}

	let rulesAdded = 0;
	let rulesUpdated = 0;
	let rulesRemoved = 0;
	let deduplicated = 0;

	for (const rule of rules) {
		const cleanId = sanitizeId(rule.id, "rule.id");
		const cleanSupersedes = sanitizeId(rule.supersedes, "rule.supersedes");
		const normBody = normalizeTextForMatch(rule.text);

		let matchIdx = -1;
		if (cleanId) matchIdx = ruleLines.findIndex((l) => ID_TAG_RE.exec(l)?.[1] === cleanId);
		if (matchIdx < 0 && cleanSupersedes) {
			matchIdx = ruleLines.findIndex((l) => ID_TAG_RE.exec(l)?.[1] === cleanSupersedes);
		}
		if (matchIdx < 0 && normBody) {
			matchIdx = ruleLines.findIndex((l) => normalizeTextForMatch(l) === normBody);
		}

		if (rule.remove) {
			if (matchIdx >= 0) {
				ruleLines.splice(matchIdx, 1);
				rulesRemoved++;
			}
			continue;
		}

		const nextLine = buildRuleLine(rule, cleanId);
		if (matchIdx >= 0) {
			if (ruleLines[matchIdx] === nextLine) {
				deduplicated++;
			} else {
				ruleLines[matchIdx] = nextLine;
				rulesUpdated++;
			}
		} else {
			ruleLines.push(nextLine);
			rulesAdded++;
		}
	}

	// Ensure every topical note under memory/ has a link in MEMORY.md so zero orphan_note remains.
	const noteEntries = readdirSync(memoryDir, { withFileTypes: true })
		.filter((entry) => !entry.name.startsWith(".") && entry.name.toLowerCase().endsWith(".md"))
		.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of noteEntries) {
		const fullNote = join(memoryDir, entry.name);
		const stat = lstatSync(fullNote);
		if (stat.isSymbolicLink() || !stat.isFile()) continue;
		const rel = `memory/${entry.name}`;
		const key = rel.toLowerCase();
		if (!topicLinksByRel.has(key)) {
			const slug = entry.name.slice(0, -3);
			const title = preferredTitles.get(slug) ?? readNoteHeading(fullNote, slug);
			const compactLabel = title.length > 48 ? `${title.slice(0, 45).trimEnd()}...` : title;
			topicLinksByRel.set(key, `- [${compactLabel}](${rel})`);
		}
	}

	// Deduplicate ruleLines and regularLines.
	const dedupe = (items: string[]): string[] => {
		const seen = new Set<string>();
		const out: string[] = [];
		for (const item of items) {
			if (seen.has(item)) {
				deduplicated++;
				continue;
			}
			seen.add(item);
			out.push(item);
		}
		return out;
	};
	const dedupedRules = dedupe(ruleLines);
	const dedupedRegular = dedupe(regularLines);
	const topicLinks = [...topicLinksByRel.values()];

	const offloadedBullets: string[] = [];
	let rendered = formatMemoryIndex(heading, dedupedRules, topicLinks, dedupedRegular);

	// Step 1: offload non-priority bullets to memory/overflow-notes.md when over byte or char budget.
	if (!indexSizeWithinBudget(rendered) && dedupedRegular.length > 0) {
		while (!indexSizeWithinBudget(rendered) && dedupedRegular.length > 0) {
			const moved = dedupedRegular.shift();
			if (moved) offloadedBullets.push(moved);
			if (!topicLinksByRel.has("memory/overflow-notes.md")) {
				const link = "- [Overflow notes](memory/overflow-notes.md)";
				topicLinksByRel.set("memory/overflow-notes.md", link);
				topicLinks.push(link);
			}
			rendered = formatMemoryIndex(heading, dedupedRules, topicLinks, dedupedRegular);
		}
	}

	// Step 2: shorten verbose topic link labels while keeping every link target intact.
	if (!indexSizeWithinBudget(rendered) && topicLinks.length > 0) {
		for (let i = 0; i < topicLinks.length; i++) {
			const match = TOPIC_LINK_RE.exec(topicLinks[i]);
			if (!match) continue;
			const slug = match[3].replace(/\.md$/i, "");
			const shortLabel = slug.length > 24 ? slug.slice(0, 24) : slug;
			topicLinks[i] = `- [${shortLabel}](${match[2]})`;
		}
		rendered = formatMemoryIndex(heading, dedupedRules, topicLinks, dedupedRegular);
	}

	// Step 3: if standing rules themselves push over budget, move oldest rules to overflow-notes.md.
	while (!indexSizeWithinBudget(rendered) && dedupedRules.length > 1) {
		const movedRule = dedupedRules.shift();
		if (movedRule) offloadedBullets.push(movedRule);
		if (!topicLinksByRel.has("memory/overflow-notes.md")) {
			const link = "- [overflow-notes](memory/overflow-notes.md)";
			topicLinksByRel.set("memory/overflow-notes.md", link);
			topicLinks.push(link);
		}
		rendered = formatMemoryIndex(heading, dedupedRules, topicLinks, dedupedRegular);
	}

	// Step 4: final guard if a single remaining rule line still exceeds budget.
	if (!indexSizeWithinBudget(rendered) && dedupedRules.length === 1) {
		const excessText = dedupedRules[0];
		offloadedBullets.push(excessText);
		if (!topicLinksByRel.has("memory/overflow-notes.md")) {
			const link = "- [overflow-notes](memory/overflow-notes.md)";
			topicLinksByRel.set("memory/overflow-notes.md", link);
			topicLinks.push(link);
		}
		const maxRuleChars = Math.max(40, INDEX_CHAR_BUDGET - formatMemoryIndex(heading, [], topicLinks, []).length - 8);
		dedupedRules[0] = `${dedupedRules[0].slice(0, maxRuleChars).trimEnd()}...`;
		rendered = formatMemoryIndex(heading, dedupedRules, topicLinks, []);
	}

	const overflowedToNotes = appendOverflowBullets(memoryDir, offloadedBullets);
	if (overflowedToNotes > 0 && !topicLinksByRel.has("memory/overflow-notes.md")) {
		const link = "- [overflow-notes](memory/overflow-notes.md)";
		topicLinks.push(link);
		rendered = formatMemoryIndex(heading, dedupedRules, topicLinks, dedupedRegular);
	}

	const indexChanged = existing !== rendered;
	if (indexChanged) {
		writeFileAtomicSafe(indexPath, rendered);
	}
	return {
		rulesAdded,
		rulesUpdated,
		rulesRemoved,
		deduplicated,
		overflowedToNotes,
		indexChanged,
		overflowChanged: overflowedToNotes > 0,
	};
}

export function applyMemoryUpsert(scope: MemoryScopeConfig, input: MemoryUpsertInput): MemoryUpsertSummary {
	const rules = input.rules ?? [];
	const entries = input.entries ?? [];
	if (rules.length === 0 && entries.length === 0) {
		throw new Error("memory_upsert requires at least one item in `rules` or `entries`");
	}

	assertSafeDir(scope.channelDir);
	const memoryDir = join(scope.channelDir, "memory");
	assertSafeDir(memoryDir);

	const groupedEntries = new Map<string, MemoryUpsertEntry[]>();
	const preferredTitles = new Map<string, string>();
	for (const entry of entries) {
		const slug = normalizeTopicSlug(entry.topic);
		const list = groupedEntries.get(slug);
		if (list) list.push(entry);
		else groupedEntries.set(slug, [entry]);
		if (entry.topicTitle?.trim() && !preferredTitles.has(slug)) {
			preferredTitles.set(slug, entry.topicTitle.trim());
		}
	}

	const updatedFiles: string[] = [];
	let entriesAdded = 0;
	let entriesOverwritten = 0;
	let deduplicated = 0;

	for (const [slug, topicEntries] of groupedEntries) {
		const notePath = join(memoryDir, `${slug}.md`);
		const stats = upsertTopicNote(notePath, slug, topicEntries);
		entriesAdded += stats.added;
		entriesOverwritten += stats.overwritten;
		deduplicated += stats.deduplicated;
		if (stats.changed) updatedFiles.push(`${scope.channelId}/memory/${slug}.md`);
	}

	const idxStats = updateAndCompactIndex(scope, rules, preferredTitles);
	deduplicated += idxStats.deduplicated;
	if (idxStats.indexChanged) updatedFiles.push(`${scope.channelId}/MEMORY.md`);
	if (idxStats.overflowChanged && !updatedFiles.includes(`${scope.channelId}/memory/overflow-notes.md`)) {
		updatedFiles.push(`${scope.channelId}/memory/overflow-notes.md`);
	}

	const scopedFiles = collectScopedMemoryFiles(scope);
	const indexFile = scopedFiles.find((f) => f.relativePath === `${scope.channelId}/MEMORY.md`);
	const lintFindings = lintMemoryLayout(scopedFiles);

	return {
		updatedFiles,
		rulesAdded: idxStats.rulesAdded,
		rulesUpdated: idxStats.rulesUpdated,
		rulesRemoved: idxStats.rulesRemoved,
		entriesAdded,
		entriesOverwritten,
		deduplicated,
		overflowedToNotes: idxStats.overflowedToNotes,
		indexBytes: indexFile ? Buffer.byteLength(indexFile.content, "utf8") : 0,
		indexChars: indexFile ? [...indexFile.content].length : 0,
		lintFindings,
	};
}

const memoryRuleSchema = Type.Object({
	id: Type.Optional(Type.String({ description: "Optional stable ID for future updates" })),
	text: Type.String({ description: "Concise standing rule or preference text" }),
	priority: Type.Optional(
		Type.Union([Type.Literal("rule"), Type.Literal("high")], {
			description: 'Tag prefix in MEMORY.md ("rule" default or "high" for [priority: high])',
		}),
	),
	supersedes: Type.Optional(Type.String({ description: "Previous rule id replaced by this rule" })),
	remove: Type.Optional(Type.Boolean({ description: "Set true to delete a matching standing rule" })),
});

const memoryEntrySchema = Type.Object({
	topic: Type.String({
		description: 'Topical note slug (e.g. "profile", "projects", "timeline"); stored at memory/<topic>.md',
	}),
	topicTitle: Type.Optional(Type.String({ description: "Human-readable heading for the note" })),
	section: Type.Optional(Type.String({ description: "Optional H2 subheading inside the topic note" })),
	id: Type.Optional(Type.String({ description: "Optional stable fact ID for deterministic overwrite" })),
	key: Type.Optional(
		Type.String({ description: 'Optional fact key (e.g. "Harvard chairperson") for in-place key overwrite' }),
	),
	value: Type.String({ description: "Fact or updated state value" }),
	date: Type.Optional(Type.String({ description: "Optional source date or session reference" })),
	supersedes: Type.Optional(Type.String({ description: "Optional previous fact id replaced by this update" })),
	archivePrevious: Type.Optional(
		Type.Boolean({ description: "Archive superseded value under ## Superseded History (default true)" }),
	),
});

const memoryUpsertSchema = Type.Object({
	label: Type.String({ description: "Brief description of what memory updates are being applied (shown to user)" }),
	rules: Type.Optional(Type.Array(memoryRuleSchema, { description: "Standing rules/preferences for MEMORY.md" })),
	entries: Type.Optional(Type.Array(memoryEntrySchema, { description: "Topical facts/updates for memory/*.md" })),
});

export function createMemoryUpsertTool(
	scope: MemoryScopeConfig,
): AgentTool<typeof memoryUpsertSchema> & { capabilities: readonly ["fs:write", "fs:read"] } {
	return {
		name: "memory_upsert",
		label: "memory_upsert",
		description:
			"Batch-upsert standing rules in MEMORY.md and topical entries in memory/<topic>.md with deterministic key/id overwrite, automatic index linking (zero orphan notes), 4 KiB / 1800-char index compaction, and post-write layout lint verification.",
		capabilities: ["fs:write", "fs:read"],
		parameters: memoryUpsertSchema,
		execute: async (_id, args, signal) => {
			signal?.throwIfAborted();
			const summary = applyMemoryUpsert(scope, args);
			const lintStatus =
				summary.lintFindings.length === 0
					? "lint=OK"
					: `lint=${summary.lintFindings.map((f) => `${f.kind}:${f.path}`).join(", ")}`;
			const text = [
				`Memory upsert complete (files=${summary.updatedFiles.length}, rules=+${summary.rulesAdded}/~${summary.rulesUpdated}/-${summary.rulesRemoved}, entries=+${summary.entriesAdded}/~${summary.entriesOverwritten}, overflowed=${summary.overflowedToNotes}).`,
				`MEMORY.md: ${summary.indexChars}/${INDEX_CHAR_BUDGET} chars, ${summary.indexBytes}/${INDEX_BYTE_BUDGET} bytes; ${lintStatus}.`,
			].join("\n");
			return {
				content: [{ type: "text", text }],
				details: summary,
			};
		},
	};
}
