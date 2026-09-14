/**
 * SpillGuard: derives a deterministic, bounded summary of high-signal failure
 * evidence that exists only in omitted (truncated) bash output.
 *
 * Designed to prevent the "misdiagnosis trap" where early failure evidence
 * (e.g., root cause errors, bare `FAIL` test runner markers) is omitted by
 * tail truncation, leaving the model to observe only downstream noise.
 */

export interface SpillCandidate {
	line: number;
	text: string;
	normalized: string;
	weight: number;
}

export interface SpillSummaryOptions {
	totalLines: number;
	startLine: number;
	visibleContent: string;
	firstVisibleLinePartial?: boolean;
}

const MAX_STORED_CANDIDATES = 100;
const MAX_SUMMARY_ITEMS = 5;
const MAX_STORED_LINE_LENGTH = 200;
const MAX_DISPLAY_LINE_LENGTH = 160;

/**
 * Normalizes an evidence line to catch equivalent failure signatures
 * across differences in whitespace, line numbers, memory addresses, and timestamps.
 */
export function normalizeEvidence(line: string): string {
	return line
		.trim()
		.toLowerCase()
		.replace(/\x1b\[[0-9;]*m/g, "")
		.replace(/0x[0-9a-f]+/g, "0x#")
		.replace(/\b\d{4}-\d{2}-\d{2}[tT ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "#time#")
		.replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "#time#")
		.replace(/:\d+(?::\d+)?\b/g, ":#")
		.replace(/\(\s*\d+(?:\.\d+)?\s*(?:ms|s|m)\s*\)/g, "(#dur)")
		.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, "#dur")
		.replace(/\s+/g, " ");
}

const HIGH_SIGNAL_PATTERNS: Array<{ re: RegExp; weight: number }> = [
	// Weight 3: Fatal, panic, unhandled crashes, tracebacks
	{
		re: /\b(?:traceback(?:\s+\(most recent call last\))?|panic:\s|panicked at|fatal(?:\s+error)?:\s|segmentation fault|core dumped|assertionerror|syntaxerror|typeerror|referenceerror)\b/i,
		weight: 3,
	},
	// Weight 2: Bare FAIL token (Jest, Vitest, Go test runner, etc. e.g. "FAIL tests/...", "--- FAIL: ...")
	{
		re: /\bFAIL\b/,
		weight: 2,
	},
	// Weight 2: Explicit failure and error keywords
	{
		re: /\b(?:fail:|failed|failure|failures|failing)\b/i,
		weight: 2,
	},
	{
		// Explicit diagnostics, rather than prose such as "error handling".
		re: /(?:^|\s|:)error(?:\[[^\]]+\])?\s*:|\b[1-9]\d*\s+errors?\b/i,
		weight: 2,
	},
	{
		re: /\b(?:exception|unhandled(?:rejection)?|denied|refused)\b/i,
		weight: 2,
	},
	{
		re: /\b(?:npm\s+err!?|error\[e\d+\])/i,
		weight: 2,
	},
	{
		re: /^[✗✖]\s/i,
		weight: 2,
	},
];

/**
 * Checks if a line is benign reporting (e.g. "0 failed", "no errors found")
 * or non-content noise.
 */
export function isBenignLine(line: string): boolean {
	const trimmed = line.trim();
	if (trimmed.length < 3) return true;

	// Noise lines (separators, borders)
	if (/^[=#\-*_|. :>]+$/.test(trimmed)) return true;

	// Check if this line is an explicit "0 failed / 0 errors / no errors" report:
	const hasZeroFailOrError =
		/\b0\s+(?:errors?|fail(?:ed|ures?|ing)?)\b/i.test(trimmed) ||
		/\b(?:errors?|fail(?:ed|ures?|ing)?):\s*0\b/i.test(trimmed) ||
		/\bno\s+(?:errors?|fail(?:ed|ures?)?)\b/i.test(trimmed) ||
		/\bwithout\s+(?:errors?|fail(?:ed|ures?)?)\b/i.test(trimmed);

	if (hasZeroFailOrError) {
		// Non-zero failures or errors on the same line override the benign classification
		// e.g. "1 failed, 0 errors" is NOT benign
		const hasNonZeroFailOrError =
			/\b[1-9]\d*\s+(?:errors?|fail(?:ed|ures?|ing)?)\b/i.test(trimmed) ||
			/\b(?:errors?|fail(?:ed|ures?|ing)?):\s*[1-9]\d*\b/i.test(trimmed);
		if (hasNonZeroFailOrError) {
			return false;
		}

		// Strong failure prefixes override benign classification
		const hasStrongFailure = /^\s*(?:FAIL\b|ERROR:|FATAL:|PANIC:|Error:)/.test(trimmed);
		if (hasStrongFailure) {
			return false;
		}

		return true;
	}

	return false;
}

/**
 * Returns candidate failure weight if line matches high-signal failure patterns,
 * or 0 if it does not match or is benign.
 */
export function matchFailureEvidence(line: string): number {
	if (isBenignLine(line)) {
		return 0;
	}

	let maxWeight = 0;
	for (const { re, weight } of HIGH_SIGNAL_PATTERNS) {
		if (re.test(line)) {
			if (weight > maxWeight) {
				maxWeight = weight;
			}
		}
	}
	return maxWeight;
}

function truncateString(str: string, maxLength: number): string {
	if (str.length <= maxLength) return str;
	return `${str.slice(0, maxLength - 1)}…`;
}

export class SpillGuard {
	private readonly candidates: SpillCandidate[] = [];
	private readonly seenSignatures = new Set<string>();

	/**
	 * Incrementally process a line as it streams through the accumulator.
	 * Bounded in both memory and item count.
	 */
	processLine(lineNumber: number, lineText: string): void {
		const weight = matchFailureEvidence(lineText);
		if (weight === 0) {
			return;
		}

		const normalized = normalizeEvidence(lineText);
		const sameLine = this.candidates.findIndex((candidate) => candidate.line === lineNumber);
		if (sameLine !== -1) {
			// A very long physical line can arrive in many bounded chunks. Keep one
			// observation for that line, preferring the stronger signal.
			if (this.candidates[sameLine]!.weight >= weight) return;
			this.seenSignatures.delete(this.candidates[sameLine]!.normalized);
			this.candidates.splice(sameLine, 1);
		}
		// If we've already stored this exact failure signature, keep the earliest line
		if (this.seenSignatures.has(normalized)) {
			return;
		}

		const storedText = truncateString(lineText.trim(), MAX_STORED_LINE_LENGTH);
		const candidate: SpillCandidate = {
			line: lineNumber,
			text: storedText,
			normalized,
			weight,
		};

		if (this.candidates.length < MAX_STORED_CANDIDATES) {
			this.seenSignatures.add(normalized);
			this.candidates.push(candidate);
		} else {
			// If at capacity, allow higher-weight candidate to replace a lower-weight one
			const lowestWeightIdx = this.candidates.findIndex((c) => c.weight < weight);
			if (lowestWeightIdx !== -1) {
				const evicted = this.candidates[lowestWeightIdx];
				this.seenSignatures.delete(evicted.normalized);
				this.seenSignatures.add(normalized);
				this.candidates[lowestWeightIdx] = candidate;
			}
		}
	}

	/**
	 * Compute a deterministic bounded summary of failure evidence that exists ONLY
	 * in the omitted region (lines before startLine), deduplicated against what is
	 * already visible in visibleContent.
	 */
	getSummary(options: SpillSummaryOptions): string | undefined {
		const { startLine, visibleContent, firstVisibleLinePartial = false } = options;
		// If not truncated, there is no omitted region
		if (startLine <= 1 && !firstVisibleLinePartial) {
			return undefined;
		}

		// Filter candidates to those strictly in the omitted region
		const omittedCandidates = this.candidates.filter(
			(c) => c.line < startLine || (firstVisibleLinePartial && c.line === startLine),
		);
		if (omittedCandidates.length === 0) {
			return undefined;
		}

		// Build index of evidence visible in the served tail
		const visibleLines = visibleContent.split("\n");
		const visibleRawSet = new Set<string>();
		const visibleNormSet = new Set<string>();

		for (const line of visibleLines) {
			const trimmed = line.trim();
			if (trimmed.length > 0) {
				visibleRawSet.add(trimmed);
				visibleNormSet.add(normalizeEvidence(trimmed));
			}
		}

		// Filter out any omitted evidence that is already visible in the tail
		const unseenCandidates = omittedCandidates.filter((c) => {
			if (visibleRawSet.has(c.text)) {
				return false;
			}
			if (visibleNormSet.has(c.normalized)) {
				return false;
			}
			return true;
		});

		if (unseenCandidates.length === 0) {
			return undefined;
		}

		// Rank: prioritize higher weight (fatal/panic), then chronological arrival (earliest root cause)
		unseenCandidates.sort((a, b) => b.weight - a.weight || a.line - b.line);

		const displayItems = unseenCandidates.slice(0, MAX_SUMMARY_ITEMS);
		const omittedEnd = startLine - 1;
		const linesHeader = omittedEnd === 1 ? "line 1" : `lines 1-${omittedEnd}`;

		const resultLines: string[] = [`[Omitted output contains failure evidence (${linesHeader}):]`];

		for (const item of displayItems) {
			const text = truncateString(item.text, MAX_DISPLAY_LINE_LENGTH);
			resultLines.push(`  Line ${item.line}: ${text}`);
		}

		const remaining = unseenCandidates.length - displayItems.length;
		if (remaining > 0) {
			resultLines.push(`  ... (${remaining} more failure lines in omitted output; see full log)`);
		}

		return resultLines.join("\n");
	}
}
