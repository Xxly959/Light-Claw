import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { ArchiveChunkRow, SqliteControlStore } from "../storage/sqlite-store.js";
import type { MemoryScopeConfig } from "./layout-lint.js";
import { tokenizeQuery, tokenizeText } from "./search.js";

const MAX_ARCHIVE_FILE_BYTES = 16 * 1024 * 1024;
const BM25_K1 = 1.5;
const BM25_B = 0.75;
const CHUNK_MAX_WORDS = 180;
const CHUNK_OVERLAP_WORDS = 32;
const CHUNK_MAX_CHARS = 1_200;
const EXCERPT_MAX_CHARS = 900;

export type ArchiveSourceFile = "archive.jsonl" | "log.jsonl";

export interface ArchiveSearchHit {
	sourceFile: ArchiveSourceFile;
	chunkIndex: number;
	startHeader: string;
	endHeader: string;
	score: number;
	excerpt: string;
}

interface RawArchiveRecord {
	date?: unknown;
	ts?: unknown;
	session?: unknown;
	user?: unknown;
	userName?: unknown;
	displayName?: unknown;
	speaker?: unknown;
	text?: unknown;
	isBot?: unknown;
}

interface ArchiveChunk {
	sourceFile: ArchiveSourceFile;
	chunkIndex: number;
	startHeader: string;
	endHeader: string;
	text: string;
}

function isSafeArchiveFile(hostPath: string): boolean {
	if (!existsSync(hostPath)) return false;
	try {
		const lst = lstatSync(hostPath);
		if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1 || lst.size <= 0) {
			return false;
		}
		const fd = openSync(hostPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const fst = fstatSync(fd);
			return fst.isFile() && fst.dev === lst.dev && fst.ino === lst.ino && fst.size > 0;
		} finally {
			closeSync(fd);
		}
	} catch {
		return false;
	}
}

function readSafeArchiveText(hostPath: string): string | undefined {
	if (!existsSync(hostPath)) return undefined;
	try {
		const lst = lstatSync(hostPath);
		if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1 || lst.size <= 0) {
			return undefined;
		}
		const fd = openSync(hostPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const fst = fstatSync(fd);
			if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino || fst.size <= 0) {
				return undefined;
			}
			const totalSize = fst.size;
			const toRead = Math.min(totalSize, MAX_ARCHIVE_FILE_BYTES);
			const offset = totalSize > MAX_ARCHIVE_FILE_BYTES ? totalSize - MAX_ARCHIVE_FILE_BYTES : 0;
			const buffer = Buffer.allocUnsafe(toRead);
			let readTotal = 0;
			while (readTotal < toRead) {
				const bytes = readSync(fd, buffer, readTotal, toRead - readTotal, offset + readTotal);
				if (bytes === 0) break;
				readTotal += bytes;
			}
			let slice = buffer.subarray(0, readTotal);
			if (offset > 0) {
				// Advance past any partial leading JSONL line when tail-reading an oversized archive.
				const newlineIdx = slice.indexOf(0x0a);
				if (newlineIdx >= 0 && newlineIdx + 1 < slice.length) {
					slice = slice.subarray(newlineIdx + 1);
				}
			}
			return new TextDecoder("utf-8", { fatal: false }).decode(slice);
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

const ARCHIVE_FILES: readonly ArchiveSourceFile[] = ["archive.jsonl", "log.jsonl"];

export function hasColdArchive(scope: MemoryScopeConfig): boolean {
	for (const name of ARCHIVE_FILES) {
		if (isSafeArchiveFile(join(scope.channelDir, name))) {
			return true;
		}
	}
	return false;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseArchiveRecords(rawText: string): Array<{ header: string; line: string }> {
	const records: Array<{ header: string; line: string }> = [];
	for (const rawLine of rawText.split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		let parsed: RawArchiveRecord;
		try {
			parsed = JSON.parse(trimmed) as RawArchiveRecord;
		} catch {
			continue;
		}
		const text = nonEmptyString(parsed.text);
		if (!text) continue;
		const session = nonEmptyString(parsed.session);
		const date = nonEmptyString(parsed.date) ?? nonEmptyString(parsed.ts);
		const header = session && date ? `${session} | ${date}` : (session ?? date ?? "log");
		const speaker =
			nonEmptyString(parsed.speaker) ??
			nonEmptyString(parsed.displayName) ??
			nonEmptyString(parsed.userName) ??
			nonEmptyString(parsed.user) ??
			(parsed.isBot === true ? "assistant" : "user");
		records.push({ header, line: `[${header}] ${speaker}: ${text}` });
	}
	return records;
}

function chunkArchiveRecords(
	sourceFile: ArchiveSourceFile,
	records: ReadonlyArray<{ header: string; line: string }>,
	startChunkIndex: number,
): ArchiveChunk[] {
	const units: Array<{ header: string; text: string }> = [];
	for (const rec of records) {
		const words = rec.line.split(/\s+/).filter(Boolean);
		if (words.length <= CHUNK_MAX_WORDS && rec.line.length <= CHUNK_MAX_CHARS) {
			units.push({ header: rec.header, text: rec.line });
			continue;
		}
		if (words.length > CHUNK_MAX_WORDS) {
			const step = Math.max(1, CHUNK_MAX_WORDS - CHUNK_OVERLAP_WORDS);
			for (let start = 0; start < words.length; start += step) {
				const piece = words.slice(start, start + CHUNK_MAX_WORDS).join(" ");
				if (piece.length > CHUNK_MAX_CHARS) {
					const charStep = Math.max(200, CHUNK_MAX_CHARS - 200);
					for (let c = 0; c < piece.length; c += charStep) {
						units.push({
							header: rec.header,
							text: `[${rec.header}] ${piece.slice(c, c + CHUNK_MAX_CHARS)}`,
						});
						if (c + CHUNK_MAX_CHARS >= piece.length) break;
					}
				} else {
					units.push({ header: rec.header, text: start === 0 ? piece : `[${rec.header}] ${piece}` });
				}
				if (start + CHUNK_MAX_WORDS >= words.length) break;
			}
		} else {
			const charStep = Math.max(200, CHUNK_MAX_CHARS - 200);
			for (let c = 0; c < rec.line.length; c += charStep) {
				units.push({
					header: rec.header,
					text:
						c === 0
							? rec.line.slice(c, c + CHUNK_MAX_CHARS)
							: `[${rec.header}] ${rec.line.slice(c, c + CHUNK_MAX_CHARS)}`,
				});
				if (c + CHUNK_MAX_CHARS >= rec.line.length) break;
			}
		}
	}

	const chunks: ArchiveChunk[] = [];
	let curLines: string[] = [];
	let curWords = 0;
	let curChars = 0;
	let startHeader = "";
	let endHeader = "";

	const flush = () => {
		if (curLines.length === 0) return;
		chunks.push({
			sourceFile,
			chunkIndex: startChunkIndex + chunks.length,
			startHeader,
			endHeader,
			text: curLines.join("\n"),
		});
	};

	for (const unit of units) {
		const uWords = unit.text.split(/\s+/).filter(Boolean).length;
		const uChars = unit.text.length;
		if (curLines.length > 0 && (curWords + uWords > CHUNK_MAX_WORDS || curChars + uChars + 1 > CHUNK_MAX_CHARS)) {
			flush();
			const tailWords = curLines.join(" ").split(/\s+/).filter(Boolean).slice(-CHUNK_OVERLAP_WORDS);
			const overlapLine = tailWords.join(" ");
			curLines = overlapLine ? [overlapLine] : [];
			curWords = tailWords.length;
			curChars = overlapLine.length;
			startHeader = unit.header;
		}
		if (curLines.length === 0) {
			startHeader = unit.header;
		}
		curLines.push(unit.text);
		curWords += uWords;
		curChars += uChars + 1;
		endHeader = unit.header;
	}
	flush();
	return chunks;
}

function buildArchiveExcerpt(chunkText: string, rawSurfaces: readonly string[], checkTerms: readonly string[]): string {
	if (chunkText.length <= EXCERPT_MAX_CHARS) return chunkText;
	const lower = chunkText.toLowerCase();
	let bestIdx = -1;
	for (const surface of rawSurfaces) {
		const idx = lower.indexOf(surface);
		if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) bestIdx = idx;
	}
	if (bestIdx < 0) {
		for (const term of checkTerms) {
			if (term.length < 2) continue;
			const idx = lower.indexOf(term);
			if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) bestIdx = idx;
		}
	}
	if (bestIdx < 0) return `${chunkText.slice(0, EXCERPT_MAX_CHARS)}...`;
	const start = Math.max(0, bestIdx - Math.floor(EXCERPT_MAX_CHARS / 3));
	const end = Math.min(chunkText.length, start + EXCERPT_MAX_CHARS);
	const prefix = start > 0 ? "..." : "";
	const suffix = end < chunkText.length ? "..." : "";
	return `${prefix}${chunkText.slice(start, end).trim()}${suffix}`;
}

function readArchiveRange(
	hostPath: string,
	startOffset: number,
): { dev: number; ino: number; endOffset: number; text: string } | undefined {
	if (!existsSync(hostPath)) return undefined;
	try {
		const lst = lstatSync(hostPath);
		if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1 || lst.size <= 0) {
			return undefined;
		}
		const fd = openSync(hostPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const fst = fstatSync(fd);
			if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino || fst.size <= 0) {
				return undefined;
			}
			const totalSize = fst.size;
			if (startOffset >= totalSize) {
				return { dev: fst.dev, ino: fst.ino, endOffset: totalSize, text: "" };
			}
			const toRead = Math.min(totalSize - startOffset, MAX_ARCHIVE_FILE_BYTES);
			const buffer = Buffer.allocUnsafe(toRead);
			let readTotal = 0;
			while (readTotal < toRead) {
				const bytes = readSync(fd, buffer, readTotal, toRead - readTotal, startOffset + readTotal);
				if (bytes === 0) break;
				readTotal += bytes;
			}
			let slice = buffer.subarray(0, readTotal);
			const lastNewline = slice.lastIndexOf(0x0a);
			let endOffset = startOffset + readTotal;
			if (lastNewline >= 0) {
				slice = slice.subarray(0, lastNewline + 1);
				endOffset = startOffset + lastNewline + 1;
			} else if (startOffset > 0) {
				return { dev: fst.dev, ino: fst.ino, endOffset: startOffset, text: "" };
			}
			return {
				dev: fst.dev,
				ino: fst.ino,
				endOffset,
				text: new TextDecoder("utf-8", { fatal: false }).decode(slice),
			};
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

function syncArchiveFileToSqlite(
	sqliteStore: SqliteControlStore,
	channelId: string,
	sourceFile: ArchiveSourceFile,
	hostPath: string,
): void {
	const prev = sqliteStore.getArchiveFileState(channelId, sourceFile);
	if (!existsSync(hostPath)) {
		if (prev && prev.chunkCount > 0) {
			sqliteStore.replaceArchiveFileChunks(
				channelId,
				sourceFile,
				{ dev: 0, ino: 0, byteOffset: 0, chunkCount: 0 },
				[],
			);
		}
		return;
	}
	let lst: ReturnType<typeof lstatSync>;
	try {
		lst = lstatSync(hostPath);
		if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1 || lst.size <= 0) return;
	} catch {
		return;
	}

	if (prev && prev.dev === lst.dev && prev.ino === lst.ino && prev.byteOffset === lst.size) {
		return;
	}

	const canAppend =
		prev !== undefined &&
		prev.dev === lst.dev &&
		prev.ino === lst.ino &&
		lst.size > prev.byteOffset &&
		lst.size <= MAX_ARCHIVE_FILE_BYTES;

	if (canAppend) {
		const delta = readArchiveRange(hostPath, prev.byteOffset);
		if (!delta || !delta.text) return;
		const records = parseArchiveRecords(delta.text);
		const newChunks = chunkArchiveRecords(sourceFile, records, prev.chunkCount);
		const rows: ArchiveChunkRow[] = newChunks.map((chunk) => ({
			chunkIndex: chunk.chunkIndex,
			startHeader: chunk.startHeader,
			endHeader: chunk.endHeader,
			tokens: tokenizeText(chunk.text, true).tokens.join(" "),
			body: chunk.text,
		}));
		sqliteStore.appendArchiveFileChunks(
			channelId,
			sourceFile,
			{
				dev: delta.dev,
				ino: delta.ino,
				byteOffset: delta.endOffset,
				chunkCount: prev.chunkCount + rows.length,
			},
			rows,
		);
		return;
	}

	const startOffset = lst.size > MAX_ARCHIVE_FILE_BYTES ? lst.size - MAX_ARCHIVE_FILE_BYTES : 0;
	const full = readArchiveRange(hostPath, startOffset);
	if (!full) return;
	const text = startOffset > 0 && full.text.includes("\n") ? full.text.slice(full.text.indexOf("\n") + 1) : full.text;
	const records = parseArchiveRecords(text);
	const chunks = chunkArchiveRecords(sourceFile, records, 0);
	const rows: ArchiveChunkRow[] = chunks.map((chunk) => ({
		chunkIndex: chunk.chunkIndex,
		startHeader: chunk.startHeader,
		endHeader: chunk.endHeader,
		tokens: tokenizeText(chunk.text, true).tokens.join(" "),
		body: chunk.text,
	}));
	sqliteStore.replaceArchiveFileChunks(
		channelId,
		sourceFile,
		{
			dev: full.dev,
			ino: full.ino,
			byteOffset: full.endOffset,
			chunkCount: rows.length,
		},
		rows,
	);
}

export function searchColdArchive(
	scope: MemoryScopeConfig,
	rawQuery: string,
	limit = 4,
	sqliteStore?: SqliteControlStore,
): ArchiveSearchHit[] {
	const query = rawQuery.trim().toLowerCase();
	if (!query || /[\r\n]/.test(query)) {
		throw new Error("memory_search requires a non-empty single-line query");
	}
	const parsedQuery = tokenizeQuery(query);
	if (parsedQuery.terms.length === 0) return [];
	const boundedLimit = Math.max(1, Math.min(8, Math.trunc(limit)));

	if (sqliteStore) {
		for (const name of ARCHIVE_FILES) {
			syncArchiveFileToSqlite(sqliteStore, scope.channelId, name, join(scope.channelDir, name));
		}
		const distinctTerms = [...new Set(parsedQuery.terms)];
		const ftsExpr = distinctTerms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
		const ftsHits = sqliteStore.searchArchiveFts(scope.channelId, ftsExpr, Math.max(boundedLimit * 4, 16));
		const filtered = ftsHits.filter((hit) => {
			if (parsedQuery.checkTerms.length === 0) return true;
			const tokenSet = new Set(tokenizeText(hit.body, true).tokens);
			return parsedQuery.checkTerms.some((term) => tokenSet.has(term));
		});
		if (filtered.length === 0) return [];
		const top = filtered
			.slice(0, boundedLimit)
			.sort((a, b) => a.chunkIndex - b.chunkIndex || a.sourceFile.localeCompare(b.sourceFile));
		return top.map((hit) => ({
			sourceFile: hit.sourceFile as ArchiveSourceFile,
			chunkIndex: hit.chunkIndex,
			startHeader: hit.startHeader,
			endHeader: hit.endHeader,
			score: Number(Math.max(0.0001, -hit.rank).toFixed(4)),
			excerpt: buildArchiveExcerpt(hit.body, parsedQuery.rawSurfaces, parsedQuery.checkTerms),
		}));
	}

	const chunks: ArchiveChunk[] = [];
	for (const name of ARCHIVE_FILES) {
		const rawText = readSafeArchiveText(join(scope.channelDir, name));
		if (!rawText) continue;
		const records = parseArchiveRecords(rawText);
		if (records.length === 0) continue;
		chunks.push(...chunkArchiveRecords(name, records, chunks.length));
	}
	if (chunks.length === 0) return [];

	const distinctQueryTerms = [...new Set(parsedQuery.terms)];
	const docTokenSets: Set<string>[] = [];
	const docTermCounts: Map<string, number>[] = [];
	const docLens: number[] = [];
	const df = new Map<string, number>();

	for (const chunk of chunks) {
		const toks = tokenizeText(chunk.text, true).tokens;
		const tf = new Map<string, number>();
		const set = new Set<string>();
		for (const tok of toks) {
			tf.set(tok, (tf.get(tok) ?? 0) + 1);
			set.add(tok);
		}
		docTermCounts.push(tf);
		docTokenSets.push(set);
		docLens.push(Math.max(1, toks.length));
		for (const term of distinctQueryTerms) {
			if (set.has(term)) df.set(term, (df.get(term) ?? 0) + 1);
		}
	}

	const nDocs = chunks.length;
	const avgdl = Math.max(1, docLens.reduce((acc, len) => acc + len, 0) / nDocs);
	const scored: Array<{ score: number; chunk: ArchiveChunk }> = [];

	for (let i = 0; i < nDocs; i++) {
		const set = docTokenSets[i];
		let matchedCheck = 0;
		for (const term of parsedQuery.checkTerms) {
			if (set.has(term)) matchedCheck++;
		}
		if (matchedCheck === 0) continue;

		const tfMap = docTermCounts[i];
		const dl = docLens[i];
		let bm25 = 0;
		let matchedTotal = 0;
		for (const term of distinctQueryTerms) {
			const tf = tfMap.get(term) ?? 0;
			if (tf <= 0) continue;
			matchedTotal++;
			const nq = df.get(term) ?? 0;
			const idf = Math.log((nDocs - nq + 0.5) / (nq + 0.5) + 1.0);
			const denom = tf + BM25_K1 * (1.0 - BM25_B + BM25_B * (dl / avgdl));
			bm25 += idf * ((tf * (BM25_K1 + 1.0)) / denom);
		}
		if (bm25 <= 0) continue;
		const finalScore = bm25 * (1 + 0.35 * (matchedTotal / distinctQueryTerms.length));
		scored.push({ score: finalScore, chunk: chunks[i] });
	}

	if (scored.length === 0) return [];
	const top = scored
		.sort((a, b) => b.score - a.score || a.chunk.chunkIndex - b.chunk.chunkIndex)
		.slice(0, boundedLimit)
		.sort((a, b) => a.chunk.chunkIndex - b.chunk.chunkIndex);

	return top.map(({ score, chunk }) => ({
		sourceFile: chunk.sourceFile,
		chunkIndex: chunk.chunkIndex,
		startHeader: chunk.startHeader,
		endHeader: chunk.endHeader,
		score: Number(score.toFixed(4)),
		excerpt: buildArchiveExcerpt(chunk.text, parsedQuery.rawSurfaces, parsedQuery.checkTerms),
	}));
}
