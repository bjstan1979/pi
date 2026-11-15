/**
 * Shared diff computation utilities for the edit and similar tools.
 */

import * as Diff from "diff";
import { constants } from "fs";
import { access, readFile } from "fs/promises";
import { splitBom } from "../../utils/text.ts";
import { resolveToCwd } from "./path-utils.ts";

export function normalizeToLF(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Apply replacements matched in `normalizeToLF(originalContent)` to `originalContent` itself.
 * Text outside the replaced ranges keeps its bytes, including its line endings. Line breaks in
 * the new text get the line ending of the line where the replaced range starts. The result,
 * normalized to LF, equals the replacements applied to the normalized content.
 */
export function applyReplacementsToOriginal(originalContent: string, replacements: TextReplacement[]): string {
	// Only CRLF changes length when normalizing: the LF of the n-th CRLF (at original offset p) is at
	// p - n in the normalized text. Adding the number of CRLFs before a normalized offset gives the
	// original offset, and a range that covers that LF covers the whole CRLF.
	let crlfBefore = 0;
	let nextCrlf = originalContent.indexOf("\r\n");
	const toOriginal = (offset: number): number => {
		while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
			crlfBefore++;
			nextCrlf = originalContent.indexOf("\r\n", nextCrlf + 2);
		}
		return offset + crlfBefore;
	};

	const parts: string[] = [];
	let endsWithCr = false;
	const push = (part: string): void => {
		if (part.length === 0) return;
		// A CR before a seam and an LF after it would merge into one CRLF line break, for example a kept
		// lone CR followed by inserted text that starts with LF, or both sides of a deleted range. Adding
		// an LF turns the CR into a CRLF of its own, so the written file has the line breaks the diff shows.
		if (endsWithCr && part[0] === "\n") parts.push("\n");
		parts.push(part);
		endsWithCr = part[part.length - 1] === "\r";
	};
	let position = 0;
	for (const replacement of replacements) {
		const start = toOriginal(replacement.matchIndex);
		push(originalContent.slice(position, start));
		const ending = getLineEndingAt(originalContent, start);
		push(ending === "\n" ? replacement.newText : replacement.newText.replaceAll("\n", ending));
		position = toOriginal(replacement.matchIndex + replacement.matchLength);
	}
	push(originalContent.slice(position));
	return parts.join("");
}

/**
 * Line ending of the line containing `offset`: its own LF or CRLF, or that of the line before
 * for an unterminated last line. A lone CR only counts in files without any LF (classic Mac
 * line endings); elsewhere it is more likely a control character inside a line.
 */
function getLineEndingAt(content: string, offset: number): "\r\n" | "\n" | "\r" {
	let lineFeed = content.indexOf("\n", offset);
	if (lineFeed === -1) lineFeed = content.lastIndexOf("\n", offset);
	if (lineFeed === -1) return content.includes("\r") ? "\r" : "\n";
	return content[lineFeed - 1] === "\r" ? "\r\n" : "\n";
}

/**
 * Normalize text for fuzzy matching. Applies progressive transformations:
 * - Strip trailing whitespace from each line
 * - Normalize smart quotes to ASCII equivalents
 * - Normalize Unicode dashes/hyphens to ASCII hyphen
 * - Normalize special Unicode spaces to regular space
 */
/** Length-preserving folds applied after NFKC and per-line trimEnd. */
function applyFuzzyCharacterMap(text: string): string {
	return (
		text
			// Smart single quotes → '
			.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
			// Smart double quotes → "
			.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
			// Various dashes/hyphens → -
			// U+2010 hyphen, U+2011 non-breaking hyphen, U+2012 figure dash,
			// U+2013 en-dash, U+2014 em-dash, U+2015 horizontal bar, U+2212 minus
			.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
			// Special spaces → regular space
			// U+00A0 NBSP, U+2002-U+200A various spaces, U+202F narrow NBSP,
			// U+205F medium math space, U+3000 ideographic space
			.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ")
	);
}

export function normalizeForFuzzyMatch(text: string): string {
	return applyFuzzyCharacterMap(
		text
			.normalize("NFKC")
			// Strip trailing whitespace per line
			.split("\n")
			.map((line) => line.trimEnd())
			.join("\n"),
	);
}

function splitLinesWithEndings(content: string): string[] {
	return content.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

interface LineSpan {
	start: number;
	end: number;
}

interface MatchedEdit {
	editIndex: number;
	matchIndex: number;
	matchLength: number;
	newText: string;
}

/** Replacement of `matchLength` characters at `matchIndex` with `newText`. */
export type TextReplacement = Pick<MatchedEdit, "matchIndex" | "matchLength" | "newText">;

function getLineSpans(content: string): LineSpan[] {
	let offset = 0;
	return splitLinesWithEndings(content).map((line) => {
		const span = { start: offset, end: offset + line.length };
		offset = span.end;
		return span;
	});
}

function getReplacementLineRange(lines: LineSpan[], replacement: TextReplacement) {
	const replacementStart = replacement.matchIndex;
	const replacementEnd = replacement.matchIndex + replacement.matchLength;

	let startLine = -1;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (replacementStart >= line.start && replacementStart < line.end) {
			startLine = i;
			break;
		}
	}
	if (startLine === -1) {
		throw new Error("Replacement range is outside the base content.");
	}

	let endLine = startLine;
	while (endLine < lines.length && lines[endLine].end < replacementEnd) {
		endLine++;
	}
	if (endLine >= lines.length) {
		throw new Error("Replacement range is outside the base content.");
	}

	return { startLine, endLine: endLine + 1 };
}

function applyReplacements(content: string, replacements: TextReplacement[], offset = 0): string {
	let result = content;
	for (let i = replacements.length - 1; i >= 0; i--) {
		const replacement = replacements[i];
		const matchIndex = replacement.matchIndex - offset;
		result =
			result.substring(0, matchIndex) + replacement.newText + result.substring(matchIndex + replacement.matchLength);
	}
	return result;
}

/**
 * Turn replacements matched against `baseContent` into replacements of
 * `originalContent` that keep unchanged line blocks from the original.
 *
 * This is useful when `baseContent` is a normalized view of the original. Each
 * replacement is widened to the lines it actually touches, and those touched
 * lines are rewritten from the normalized base; all other lines keep their
 * original text. The actual replacement ranges drive preservation so
 * duplicate normalized lines cannot be aligned to the wrong occurrence.
 */
function widenReplacementsToLines(
	originalContent: string,
	baseContent: string,
	replacements: TextReplacement[],
): TextReplacement[] {
	const originalLines = getLineSpans(originalContent);
	const baseLines = getLineSpans(baseContent);
	if (originalLines.length !== baseLines.length) {
		throw new Error("Cannot preserve unchanged lines because the base content has a different line count.");
	}

	const groups: Array<{ startLine: number; endLine: number; replacements: TextReplacement[] }> = [];
	const sortedReplacements = [...replacements].sort((a, b) => a.matchIndex - b.matchIndex);
	for (const replacement of sortedReplacements) {
		const range = getReplacementLineRange(baseLines, replacement);
		const current = groups[groups.length - 1];
		if (current && range.startLine < current.endLine) {
			current.endLine = Math.max(current.endLine, range.endLine);
			current.replacements.push(replacement);
			continue;
		}
		groups.push({ ...range, replacements: [replacement] });
	}

	return groups.map((group) => {
		const groupStartOffset = baseLines[group.startLine].start;
		const groupEndOffset = baseLines[group.endLine - 1].end;
		const originalStart = originalLines[group.startLine].start;
		return {
			matchIndex: originalStart,
			matchLength: originalLines[group.endLine - 1].end - originalStart,
			newText: applyReplacements(
				baseContent.slice(groupStartOffset, groupEndOffset),
				group.replacements,
				groupStartOffset,
			),
		};
	});
}

export interface FuzzyMatchResult {
	/** Whether a match was found */
	found: boolean;
	/** The index where the match starts (in the content that should be used for replacement) */
	index: number;
	/** Length of the matched text */
	matchLength: number;
	/** Whether fuzzy matching was used (false = exact match) */
	usedFuzzyMatch: boolean;
	/**
	 * The content to use for replacement operations.
	 * When exact match: original content. When fuzzy match: normalized content.
	 */
	contentForReplacement: string;
}

export interface Edit {
	oldText: string;
	newText: string;
}

export interface AppliedEditsResult {
	baseContent: string;
	newContent: string;
	/** Sorted replacements of `baseContent` that turn it into `newContent` */
	replacements: TextReplacement[];
}

/**
 * Find oldText in content, trying exact match first, then fuzzy match.
 * When fuzzy matching is used, the returned contentForReplacement is the
 * fuzzy-normalized version of the content (trailing whitespace stripped,
 * Unicode quotes/dashes normalized to ASCII).
 */
export function fuzzyFindText(content: string, oldText: string): FuzzyMatchResult {
	// Try exact match first
	const exactIndex = content.indexOf(oldText);
	if (exactIndex !== -1) {
		return {
			found: true,
			index: exactIndex,
			matchLength: oldText.length,
			usedFuzzyMatch: false,
			contentForReplacement: content,
		};
	}

	// Try fuzzy match - work entirely in normalized space
	const fuzzyContent = normalizeForFuzzyMatch(content);
	const fuzzyOldText = normalizeForFuzzyMatch(oldText);
	const fuzzyIndex = fuzzyContent.indexOf(fuzzyOldText);

	if (fuzzyIndex === -1) {
		return {
			found: false,
			index: -1,
			matchLength: 0,
			usedFuzzyMatch: false,
			contentForReplacement: content,
		};
	}

	// When fuzzy matching, return offsets in normalized space. Callers can use
	// the normalized content to compute replacements, then decide how much of
	// that normalized output should be written back.
	return {
		found: true,
		index: fuzzyIndex,
		matchLength: fuzzyOldText.length,
		usedFuzzyMatch: true,
		contentForReplacement: fuzzyContent,
	};
}

/** Non-overlapping count, the same occurrences `indexOf` can select. An empty needle is not a match. */
function countNonOverlapping(content: string, needle: string): number {
	if (needle.length === 0) return 0;
	let count = 0;
	let from = 0;
	while (from <= content.length) {
		const index = content.indexOf(needle, from);
		if (index === -1) return count;
		count++;
		from = index + needle.length;
	}
	return count;
}

function assertDisjointMatches(matches: MatchedEdit[], path: string): void {
	const sorted = [...matches].sort((a, b) => a.matchIndex - b.matchIndex);
	for (let i = 1; i < sorted.length; i++) {
		const previous = sorted[i - 1];
		const current = sorted[i];
		if (previous.matchIndex + previous.matchLength > current.matchIndex) {
			throw new Error(
				`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
			);
		}
	}
}

function getNotFoundError(path: string, editIndex: number, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(
			`Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`,
		);
	}
	return new Error(
		`Could not find edits[${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.`,
	);
}

function getDuplicateError(path: string, editIndex: number, totalEdits: number, occurrences: number): Error {
	if (totalEdits === 1) {
		return new Error(
			`Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`,
		);
	}
	return new Error(
		`Found ${occurrences} occurrences of edits[${editIndex}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`,
	);
}

function getEmptyOldTextError(path: string, editIndex: number, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(`oldText must not be empty in ${path}.`);
	}
	return new Error(`edits[${editIndex}].oldText must not be empty in ${path}.`);
}

function getNoChangeError(path: string, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(
			`No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`,
		);
	}
	return new Error(`No changes made to ${path}. The replacements produced identical content.`);
}

function editOverlapError(path: string, earlier: number, later: number): Error {
	return new Error(
		`edits[${earlier}] and edits[${later}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
	);
}

function spansOverlap(start: number, end: number, otherStart: number, otherEnd: number): boolean {
	return start < otherEnd && otherStart < end;
}

/**
 * NFKC offset of a source boundary, or null if the cut is not a normalization boundary.
 * Prefix length is accepted only when `nfkc(left) + nfkc(right) === nfkc(full)`, so a combining
 * sequence that crosses the cut is not mapped by a wrong length. This is not
 * `normalizeForFuzzyMatch(prefix).length`: trimEnd would drop spaces that are not trailing
 * in the full line.
 */
function stableNfkcOffset(content: string, offset: number): number | null {
	if (offset < 0 || offset > content.length) return null;
	if (offset > 0 && offset < content.length) {
		const previous = content.charCodeAt(offset - 1);
		const next = content.charCodeAt(offset);
		if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) return null;
	}
	const left = content.slice(0, offset).normalize("NFKC");
	const right = content.slice(offset).normalize("NFKC");
	if (left + right !== content.normalize("NFKC")) return null;
	return left.length;
}

/** Map an NFKC offset through the same per-line trimEnd that fuzzy matching applies. */
function adjustTrimmedOffset(nfkc: string, nfkcOffset: number): number {
	let removed = 0;
	let lineStart = 0;
	for (let index = 0; index <= nfkc.length; index++) {
		if (index !== nfkc.length && nfkc[index] !== "\n") continue;
		const line = nfkc.slice(lineStart, index);
		const trimmedLength = line.trimEnd().length;
		if (nfkcOffset <= index) {
			const position = nfkcOffset - lineStart;
			if (position <= trimmedLength) return nfkcOffset - removed;
			// Deleted trailing whitespace, or the newline that moves back to the trim point.
			return lineStart - removed + trimmedLength;
		}
		removed += line.length - trimmedLength;
		lineStart = index + 1;
	}
	return nfkcOffset - removed;
}

/** NFKC characters in [start, end) that survive per-line trimEnd, including covered newlines. */
function trimSurvivingSlice(nfkc: string, start: number, end: number): string {
	let surviving = "";
	let lineStart = 0;
	for (let index = 0; index <= nfkc.length; index++) {
		if (index !== nfkc.length && nfkc[index] !== "\n") continue;
		const line = nfkc.slice(lineStart, index);
		const trimmedLength = line.trimEnd().length;
		const segmentStart = Math.max(start, lineStart);
		const segmentEnd = Math.min(end, index);
		if (segmentStart < segmentEnd) {
			const localStart = segmentStart - lineStart;
			const keepEnd = Math.min(segmentEnd - lineStart, trimmedLength);
			if (localStart < keepEnd) surviving += line.slice(localStart, keepEnd);
		}
		if (index < nfkc.length && start <= index && end > index) surviving += "\n";
		lineStart = index + 1;
		if (lineStart > end) break;
	}
	return surviving;
}

/**
 * Map a source span onto `fuzzyContent` without searching for the normalized needle.
 * A search would retarget a ligature or NBSP hit onto an ASCII twin. Null means the
 * boundaries are not stable, or the span collapses into trimmed whitespace.
 */
function mapSourceSpanToFuzzy(
	content: string,
	start: number,
	end: number,
	fuzzyContent: string,
): { start: number; end: number } | null {
	const nfkcStart = stableNfkcOffset(content, start);
	const nfkcEnd = stableNfkcOffset(content, end);
	if (nfkcStart === null || nfkcEnd === null || nfkcEnd < nfkcStart) return null;
	const nfkc = content.normalize("NFKC");
	const middle = content.slice(start, end).normalize("NFKC");
	if (nfkc.slice(nfkcStart, nfkcStart + middle.length) !== middle || nfkcStart + middle.length !== nfkcEnd) {
		return null;
	}
	const fuzzyStart = adjustTrimmedOffset(nfkc, nfkcStart);
	const fuzzyEnd = adjustTrimmedOffset(nfkc, nfkcEnd);
	if (fuzzyEnd <= fuzzyStart) return null;
	const image = applyFuzzyCharacterMap(trimSurvivingSlice(nfkc, nfkcStart, nfkcEnd));
	if (fuzzyContent.slice(fuzzyStart, fuzzyEnd) !== image) return null;
	return { start: fuzzyStart, end: fuzzyEnd };
}

interface FuzzyLineGroup {
	startLine: number;
	endLine: number;
	sourceStart: number;
	sourceEnd: number;
	fuzzyStart: number;
	fuzzyEnd: number;
	edits: MatchedEdit[];
}

function groupFuzzyEditsByLine(
	originalLines: LineSpan[],
	fuzzyLines: LineSpan[],
	fuzzyMatches: MatchedEdit[],
): FuzzyLineGroup[] {
	const groups: FuzzyLineGroup[] = [];
	const sorted = [...fuzzyMatches].sort((left, right) => left.matchIndex - right.matchIndex);
	for (const edit of sorted) {
		const range = getReplacementLineRange(fuzzyLines, edit);
		const current = groups[groups.length - 1];
		if (current && range.startLine < current.endLine) {
			current.endLine = Math.max(current.endLine, range.endLine);
			current.sourceEnd = originalLines[current.endLine - 1].end;
			current.fuzzyEnd = fuzzyLines[current.endLine - 1].end;
			current.edits.push(edit);
			continue;
		}
		groups.push({
			startLine: range.startLine,
			endLine: range.endLine,
			sourceStart: originalLines[range.startLine].start,
			sourceEnd: originalLines[range.endLine - 1].end,
			fuzzyStart: fuzzyLines[range.startLine].start,
			fuzzyEnd: fuzzyLines[range.endLine - 1].end,
			edits: [edit],
		});
	}
	return groups;
}

function sourceLineStart(originalLines: LineSpan[], fuzzyLines: LineSpan[], edit: MatchedEdit): number {
	return originalLines[getReplacementLineRange(fuzzyLines, edit).startLine].start;
}

/**
 * Fold exact spans that sit on a fuzzy writeback line into that line's normalized replacements.
 * The exact span is mapped from its source offsets. It is not looked up again in the normalized
 * text. A real character overlap, or a span that cannot be separated from a normalized grapheme,
 * is rejected. Other exact spans stay source splices, so untouched bytes are not rewritten.
 */
function mergeDisjointExactIntoFuzzy(
	content: string,
	fuzzyContent: string,
	exactMatches: MatchedEdit[],
	fuzzyMatches: MatchedEdit[],
	path: string,
): { standalone: TextReplacement[]; fuzzyReplacements: TextReplacement[] } {
	const originalLines = getLineSpans(content);
	const fuzzyLines = getLineSpans(fuzzyContent);
	if (originalLines.length !== fuzzyLines.length) {
		throw new Error("Cannot preserve unchanged lines because the base content has a different line count.");
	}
	const groups = groupFuzzyEditsByLine(originalLines, fuzzyLines, fuzzyMatches);
	const standalone: TextReplacement[] = [];
	const merged: TextReplacement[] = fuzzyMatches.map(({ matchIndex, matchLength, newText }) => ({
		matchIndex,
		matchLength,
		newText,
	}));
	const mergedExacts: Array<{ edit: MatchedEdit; start: number; end: number }> = [];

	for (const exact of exactMatches) {
		const exactEnd = exact.matchIndex + exact.matchLength;
		const group = groups.find((candidate) =>
			spansOverlap(exact.matchIndex, exactEnd, candidate.sourceStart, candidate.sourceEnd),
		);
		if (!group) {
			standalone.push({ matchIndex: exact.matchIndex, matchLength: exact.matchLength, newText: exact.newText });
			continue;
		}
		const contained = exact.matchIndex >= group.sourceStart && exactEnd <= group.sourceEnd;
		const mapped = contained ? mapSourceSpanToFuzzy(content, exact.matchIndex, exactEnd, fuzzyContent) : null;
		const inside = mapped !== null && mapped.start >= group.fuzzyStart && mapped.end <= group.fuzzyEnd;
		const fuzzyHit =
			mapped === null
				? undefined
				: group.edits.find((fuzzy) =>
						spansOverlap(mapped.start, mapped.end, fuzzy.matchIndex, fuzzy.matchIndex + fuzzy.matchLength),
					);
		const exactHit =
			mapped === null
				? undefined
				: mergedExacts.find((other) => spansOverlap(mapped.start, mapped.end, other.start, other.end));
		if (contained && mapped !== null && inside && !fuzzyHit && !exactHit) {
			merged.push({
				matchIndex: mapped.start,
				matchLength: mapped.end - mapped.start,
				newText: exact.newText,
			});
			mergedExacts.push({ edit: exact, start: mapped.start, end: mapped.end });
			continue;
		}
		if (exactHit) {
			const earlier = exact.matchIndex <= exactHit.edit.matchIndex ? exact.editIndex : exactHit.edit.editIndex;
			const later = earlier === exact.editIndex ? exactHit.edit.editIndex : exact.editIndex;
			throw editOverlapError(path, earlier, later);
		}
		const partner =
			fuzzyHit ??
			group.edits.find((fuzzy) => {
				const range = getReplacementLineRange(fuzzyLines, fuzzy);
				const start = originalLines[range.startLine].start;
				const end = originalLines[range.endLine - 1].end;
				return spansOverlap(exact.matchIndex, exactEnd, start, end);
			}) ??
			group.edits[0];
		if (!partner) throw editOverlapError(path, exact.editIndex, exact.editIndex);
		const partnerStart = sourceLineStart(originalLines, fuzzyLines, partner);
		const earlier = exact.matchIndex <= partnerStart ? exact.editIndex : partner.editIndex;
		const later = earlier === exact.editIndex ? partner.editIndex : exact.editIndex;
		throw editOverlapError(path, earlier, later);
	}

	return { standalone, fuzzyReplacements: widenReplacementsToLines(content, fuzzyContent, merged) };
}

/**
 * Apply one or more replacements to LF-normalized content.
 *
 * Each edit is matched against the original content. An exact occurrence is counted and
 * replaced only in that text. Fuzzy matching is used only when that edit has no exact
 * occurrence, and only that edit is widened onto normalized lines. A disjoint exact span on
 * those lines is mapped from its source offsets into the normalized line and applied there;
 * it is not searched for again, so a compatibility twin cannot steal the hit. Spans that
 * actually intersect, or that cannot be separated from a normalized grapheme, are rejected.
 * Replacements are applied together or not at all. Bytes outside the written ranges stay as
 * they were.
 */
export function applyEditsToNormalizedContent(
	normalizedContent: string,
	edits: Edit[],
	path: string,
): AppliedEditsResult {
	const normalizedEdits = edits.map((edit) => ({
		oldText: normalizeToLF(edit.oldText),
		newText: normalizeToLF(edit.newText),
	}));

	for (let i = 0; i < normalizedEdits.length; i++) {
		if (normalizedEdits[i].oldText.length === 0) {
			throw getEmptyOldTextError(path, i, normalizedEdits.length);
		}
	}

	// Exact and fuzzy matches live in different strings. Recording both against one
	// normalized copy would retarget an exact ligature or NBSP hit onto its twin.
	const exactMatches: MatchedEdit[] = [];
	const fuzzyMatches: MatchedEdit[] = [];
	let fuzzyContent = "";
	let sawFuzzy = false;
	for (let i = 0; i < normalizedEdits.length; i++) {
		const edit = normalizedEdits[i];
		const exactIndex = normalizedContent.indexOf(edit.oldText);
		if (exactIndex !== -1) {
			const occurrences = countNonOverlapping(normalizedContent, edit.oldText);
			if (occurrences > 1) {
				throw getDuplicateError(path, i, normalizedEdits.length, occurrences);
			}
			exactMatches.push({
				editIndex: i,
				matchIndex: exactIndex,
				matchLength: edit.oldText.length,
				newText: edit.newText,
			});
			continue;
		}

		if (!sawFuzzy) {
			fuzzyContent = normalizeForFuzzyMatch(normalizedContent);
			sawFuzzy = true;
		}
		const fuzzyOldText = normalizeForFuzzyMatch(edit.oldText);
		const fuzzyIndex = fuzzyOldText.length === 0 ? -1 : fuzzyContent.indexOf(fuzzyOldText);
		if (fuzzyIndex === -1) {
			throw getNotFoundError(path, i, normalizedEdits.length);
		}
		const occurrences = countNonOverlapping(fuzzyContent, fuzzyOldText);
		if (occurrences > 1) {
			throw getDuplicateError(path, i, normalizedEdits.length, occurrences);
		}
		fuzzyMatches.push({
			editIndex: i,
			matchIndex: fuzzyIndex,
			matchLength: fuzzyOldText.length,
			newText: edit.newText,
		});
	}

	assertDisjointMatches(exactMatches, path);
	assertDisjointMatches(fuzzyMatches, path);

	let standalone: TextReplacement[] = exactMatches.map(({ matchIndex, matchLength, newText }) => ({
		matchIndex,
		matchLength,
		newText,
	}));
	let fuzzyReplacements: TextReplacement[] = [];
	if (sawFuzzy) {
		const merged = mergeDisjointExactIntoFuzzy(normalizedContent, fuzzyContent, exactMatches, fuzzyMatches, path);
		standalone = merged.standalone;
		fuzzyReplacements = merged.fuzzyReplacements;
	}

	const baseContent = normalizedContent;
	const replacements = [...standalone, ...fuzzyReplacements].sort((a, b) => a.matchIndex - b.matchIndex);
	for (let i = 1; i < replacements.length; i++) {
		const previous = replacements[i - 1];
		const current = replacements[i];
		if (previous.matchIndex + previous.matchLength > current.matchIndex) {
			throw new Error(`edits overlap in ${path}. Merge them into one edit or target disjoint regions.`);
		}
	}
	const newContent = applyReplacements(baseContent, replacements);

	if (baseContent === newContent) {
		throw getNoChangeError(path, normalizedEdits.length);
	}

	return { baseContent, newContent, replacements };
}

/** Generate a standard unified patch. */
export function generateUnifiedPatch(path: string, oldContent: string, newContent: string, contextLines = 4): string {
	return Diff.createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
		context: contextLines,
		headerOptions: Diff.FILE_HEADERS_ONLY,
	});
}

/**
 * Generate a display-oriented diff string with line numbers and context.
 * Returns both the diff string and the first changed line number (in the new file).
 */
export function generateDiffString(
	oldContent: string,
	newContent: string,
	contextLines = 4,
): { diff: string; firstChangedLine: number | undefined } {
	const lineNumWidth = String(Math.max(countLines(oldContent), countLines(newContent))).length;
	const { output, firstChangedLine } = formatDisplayDiff(
		Diff.diffLines(oldContent, newContent),
		1,
		1,
		lineNumWidth,
		contextLines,
	);
	return { diff: output.join("\n"), firstChangedLine };
}

/** Number of lines as `text.split("\n").length` counts them, without building the array. */
function countLines(text: string): number {
	return countLineFeeds(text, 0, text.length) + 1;
}

function countLineFeeds(text: string, start: number, end: number): number {
	let count = 0;
	for (let index = text.indexOf("\n", start); index !== -1 && index < end; index = text.indexOf("\n", index + 1)) {
		count++;
	}
	return count;
}

/** Format jsdiff line parts as display diff lines, numbering from the given 1-based old and new lines. */
function formatDisplayDiff(
	parts: Diff.ChangeObject<string>[],
	oldStartLine: number,
	newStartLine: number,
	lineNumWidth: number,
	contextLines: number,
): { output: string[]; firstChangedLine: number | undefined } {
	const output: string[] = [];

	let oldLineNum = oldStartLine;
	let newLineNum = newStartLine;
	let lastWasChange = false;
	let firstChangedLine: number | undefined;

	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		const raw = part.value.split("\n");
		if (raw[raw.length - 1] === "") {
			raw.pop();
		}

		if (part.added || part.removed) {
			// Capture the first changed line (in the new file)
			if (firstChangedLine === undefined) {
				firstChangedLine = newLineNum;
			}

			// Show the change
			for (const line of raw) {
				if (part.added) {
					const lineNum = String(newLineNum).padStart(lineNumWidth, " ");
					output.push(`+${lineNum} ${line}`);
					newLineNum++;
				} else {
					// removed
					const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
					output.push(`-${lineNum} ${line}`);
					oldLineNum++;
				}
			}
			lastWasChange = true;
		} else {
			// Context lines - only show a few before/after changes
			const nextPartIsChange = i < parts.length - 1 && (parts[i + 1].added || parts[i + 1].removed);
			const hasLeadingChange = lastWasChange;
			const hasTrailingChange = nextPartIsChange;

			if (hasLeadingChange && hasTrailingChange) {
				if (raw.length <= contextLines * 2) {
					for (const line of raw) {
						const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
						output.push(` ${lineNum} ${line}`);
						oldLineNum++;
						newLineNum++;
					}
				} else {
					const leadingLines = raw.slice(0, contextLines);
					const trailingLines = raw.slice(raw.length - contextLines);
					const skippedLines = raw.length - leadingLines.length - trailingLines.length;

					for (const line of leadingLines) {
						const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
						output.push(` ${lineNum} ${line}`);
						oldLineNum++;
						newLineNum++;
					}

					output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
					oldLineNum += skippedLines;
					newLineNum += skippedLines;

					for (const line of trailingLines) {
						const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
						output.push(` ${lineNum} ${line}`);
						oldLineNum++;
						newLineNum++;
					}
				}
			} else if (hasLeadingChange) {
				const shownLines = raw.slice(0, contextLines);
				const skippedLines = raw.length - shownLines.length;

				for (const line of shownLines) {
					const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
					output.push(` ${lineNum} ${line}`);
					oldLineNum++;
					newLineNum++;
				}

				if (skippedLines > 0) {
					output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
					oldLineNum += skippedLines;
					newLineNum += skippedLines;
				}
			} else if (hasTrailingChange) {
				const skippedLines = Math.max(0, raw.length - contextLines);
				if (skippedLines > 0) {
					output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
					oldLineNum += skippedLines;
					newLineNum += skippedLines;
				}

				for (const line of raw.slice(skippedLines)) {
					const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
					output.push(` ${lineNum} ${line}`);
					oldLineNum++;
					newLineNum++;
				}
			} else {
				// Skip these context lines entirely
				oldLineNum += raw.length;
				newLineNum += raw.length;
			}

			lastWasChange = false;
		}
	}

	return { output, firstChangedLine };
}

/** Display diff and unified patch of an edit, as returned in the edit tool's details. */
export interface EditDiff {
	diff: string;
	patch: string;
	firstChangedLine: number | undefined;
}

/**
 * Unchanged lines diffed on each side of a replacement. Well above the 4 context lines shown, so jsdiff
 * aligns a change within its window as it would over the whole file.
 */
const DIFF_WINDOW_MARGIN_LINES = 32;

/**
 * Diff an edit only around its replacements, so time and memory follow the size of the change instead of
 * the file. The result matches generateDiffString and generateUnifiedPatch over the whole contents, except
 * that jsdiff may align runs of repeated lines differently within a window.
 */
export function generateEditDiff(
	path: string,
	baseContent: string,
	newContent: string,
	replacements: TextReplacement[],
	contextLines = 4,
): EditDiff {
	const lineNumWidth = String(Math.max(countLines(baseContent), countLines(newContent))).length;
	const skipMarker = ` ${"".padStart(lineNumWidth, " ")} ...`;
	const output: string[] = [];
	const hunks: Diff.StructuredPatchHunk[] = [];
	let firstChangedLine: number | undefined;
	for (const window of getDiffWindows(baseContent, replacements)) {
		const oldText = baseContent.slice(window.oldStart, window.oldEnd);
		const newText = newContent.slice(window.newStart, window.newEnd);
		const shown = formatDisplayDiff(
			Diff.diffLines(oldText, newText),
			window.oldLine + 1,
			window.newLine + 1,
			lineNumWidth,
			contextLines,
		);
		firstChangedLine ??= shown.firstChangedLine;
		// Both windows around a run of unchanged lines mark it as skipped; the whole-file diff shows one marker.
		if (output.at(-1) === skipMarker && shown.output[0] === skipMarker) shown.output.shift();
		// A loop, not push(...lines): spreading a replacement of many lines overflows the call stack.
		for (const line of shown.output) output.push(line);
		const patch = Diff.structuredPatch(path, path, oldText, newText, undefined, undefined, { context: contextLines });
		for (const hunk of patch.hunks) {
			hunks.push({ ...hunk, oldStart: hunk.oldStart + window.oldLine, newStart: hunk.newStart + window.newLine });
		}
	}
	const patch = Diff.formatPatch(
		{ oldFileName: path, newFileName: path, oldHeader: undefined, newHeader: undefined, hunks },
		Diff.FILE_HEADERS_ONLY,
	);
	return { diff: output.join("\n"), patch, firstChangedLine };
}

/** Matching ranges of the old and new contents around one or more replacements: offsets and 0-based first lines. */
interface DiffWindow {
	oldStart: number;
	oldEnd: number;
	oldLine: number;
	newStart: number;
	newEnd: number;
	newLine: number;
}

/** Start of the line that contains `offset`. */
function lineStartBefore(text: string, offset: number): number {
	// lastIndexOf treats a negative position as 0 and would find a line feed at offset 0.
	return offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
}

/** Whole-line windows with margin around the replacements, which are sorted and disjoint; overlapping windows merge. */
function getDiffWindows(baseContent: string, replacements: TextReplacement[]): DiffWindow[] {
	const windows: DiffWindow[] = [];
	// Offset and line deltas of the replacements before the current one, and a line-counting cursor.
	let offsetDelta = 0;
	let lineDelta = 0;
	let cursorOffset = 0;
	let cursorLine = 0;
	for (const replacement of replacements) {
		const matchEnd = replacement.matchIndex + replacement.matchLength;
		let start = lineStartBefore(baseContent, replacement.matchIndex);
		for (let i = 0; i < DIFF_WINDOW_MARGIN_LINES && start > 0; i++) {
			start = lineStartBefore(baseContent, start - 1);
		}
		let end = matchEnd;
		for (let i = 0; i <= DIFF_WINDOW_MARGIN_LINES && end < baseContent.length; i++) {
			const lineFeed = baseContent.indexOf("\n", i === 0 ? Math.max(matchEnd - 1, replacement.matchIndex) : end);
			end = lineFeed === -1 ? baseContent.length : lineFeed + 1;
		}
		const replacementOffsetDelta = replacement.newText.length - replacement.matchLength;
		const replacementLineDelta =
			countLineFeeds(replacement.newText, 0, replacement.newText.length) -
			countLineFeeds(baseContent, replacement.matchIndex, matchEnd);
		const previous = windows.at(-1);
		if (previous && start <= previous.oldEnd) {
			previous.oldEnd = Math.max(previous.oldEnd, end);
			previous.newEnd = previous.oldEnd + offsetDelta + replacementOffsetDelta;
		} else {
			cursorLine += countLineFeeds(baseContent, cursorOffset, start);
			cursorOffset = start;
			windows.push({
				oldStart: start,
				oldEnd: end,
				oldLine: cursorLine,
				newStart: start + offsetDelta,
				newEnd: end + offsetDelta + replacementOffsetDelta,
				newLine: cursorLine + lineDelta,
			});
		}
		offsetDelta += replacementOffsetDelta;
		lineDelta += replacementLineDelta;
	}
	return windows;
}

export interface EditDiffResult {
	diff: string;
	firstChangedLine: number | undefined;
}

export interface EditDiffError {
	error: string;
}

/**
 * Decode edit-tool file bytes as UTF-8.
 * Invalid sequences throw instead of becoming U+FFFD. `ignoreBOM` keeps a leading EF BB BF as U+FEFF
 * so splitBom can write the same marker back; the default TextDecoder strips it.
 */
export function decodeStrictUtf8(bytes: Uint8Array, path: string): string {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch (error) {
		if (!(error instanceof TypeError)) throw error;
		throw new Error(`Could not edit file: ${path}. File is not valid UTF-8.`);
	}
}

/**
 * Compute the diff for one or more edit operations without applying them.
 * Used for preview rendering in the TUI before the tool executes.
 */
export async function computeEditsDiff(
	path: string,
	edits: Edit[],
	cwd: string,
): Promise<EditDiffResult | EditDiffError> {
	const absolutePath = resolveToCwd(path, cwd);

	try {
		// Check if file exists and is readable
		try {
			await access(absolutePath, constants.R_OK);
		} catch (error: unknown) {
			const errorMessage = error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
			return { error: `Could not edit file: ${path}. ${errorMessage}.` };
		}

		// Read the file. Invalid UTF-8 must fail the preview the same way the edit fails, before any match.
		const rawContent = decodeStrictUtf8(await readFile(absolutePath), path);

		// Strip BOM before matching (LLM won't include invisible BOM in oldText)
		const { text: content } = splitBom(rawContent);
		const normalizedContent = normalizeToLF(content);
		const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(normalizedContent, edits, path);

		// Generate the diff
		const { diff, firstChangedLine } = generateEditDiff(path, baseContent, newContent, replacements);
		return { diff, firstChangedLine };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * Compute the diff for a single edit operation without applying it.
 * Kept as a convenience wrapper for single-edit callers.
 */
export async function computeEditDiff(
	path: string,
	oldText: string,
	newText: string,
	cwd: string,
): Promise<EditDiffResult | EditDiffError> {
	return computeEditsDiff(path, [{ oldText, newText }], cwd);
}
