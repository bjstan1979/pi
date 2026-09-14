/**
 * Shared truncation utilities for tool outputs.
 *
 * Truncation is based on two independent limits - whichever is hit first wins:
 * - Line limit (default: 2000 lines)
 * - Byte limit (default: 50KB)
 *
 * Never returns partial lines (except bash tail truncation edge case).
 */

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB
export const GREP_MAX_LINE_LENGTH = 500; // Max chars per grep match line

export interface TruncationResult {
	/** The truncated content */
	content: string;
	/** Whether truncation occurred */
	truncated: boolean;
	/** Which limit was hit: "lines", "bytes", or null if not truncated */
	truncatedBy: "lines" | "bytes" | null;
	/** Total number of lines in the original content */
	totalLines: number;
	/** Total number of bytes in the original content */
	totalBytes: number;
	/** Number of complete lines in the truncated output */
	outputLines: number;
	/** Number of bytes in the truncated output */
	outputBytes: number;
	/** Whether the first output line was partially truncated: an over-long line at the end, possibly followed by blank lines (only for tail truncation) */
	lastLinePartial: boolean;
	/** Whether the first line exceeded the byte limit (for head truncation) */
	firstLineExceedsLimit: boolean;
	/** The max lines limit that was applied */
	maxLines: number;
	/** The max bytes limit that was applied */
	maxBytes: number;
}

export interface TruncationOptions {
	/** Maximum number of lines (default: 2000) */
	maxLines?: number;
	/** Maximum number of bytes (default: 50KB) */
	maxBytes?: number;
}

function detachTruncatedString(content: string): string {
	const chunks: string[] = [];
	for (let offset = 0; offset < content.length; offset += 8192) {
		const end = Math.min(offset + 8192, content.length);
		const codeUnits = new Uint16Array(end - offset);
		for (let index = offset; index < end; index++) codeUnits[index - offset] = content.charCodeAt(index);
		chunks.push(String.fromCharCode(...codeUnits));
	}
	return chunks.join("");
}

function countTruncationLines(content: string): number {
	if (content.length === 0) return 0;
	let totalLines = content.endsWith("\n") ? 0 : 1;
	for (let index = content.indexOf("\n"); index !== -1; index = content.indexOf("\n", index + 1)) totalLines++;
	return totalLines;
}

function isBlankLine(line: string): boolean {
	return line.trim().length === 0;
}

/**
 * Format bytes as human-readable size.
 */
export function formatSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes}B`;
	} else if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)}KB`;
	} else {
		return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
	}
}

/**
 * Truncate content from the head (keep first N lines/bytes).
 * Suitable for file reads where you want to see the beginning.
 *
 * Never returns partial lines. If first line exceeds byte limit,
 * returns empty content with firstLineExceedsLimit=true.
 */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const totalLines = countTruncationLines(content);

	// Check if no truncation needed
	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return {
			content,
			truncated: false,
			truncatedBy: null,
			totalLines,
			totalBytes,
			outputLines: totalLines,
			outputBytes: totalBytes,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
			maxLines,
			maxBytes,
		};
	}

	// Check if first line alone exceeds byte limit
	if (content.length === 0) Buffer.byteLength(undefined as unknown as string, "utf-8");
	const firstLineEnd = content.indexOf("\n");
	const firstLine = content.slice(0, firstLineEnd === -1 ? content.length : firstLineEnd);
	const firstLineBytes = Buffer.byteLength(firstLine, "utf-8");
	if (firstLineBytes > maxBytes) {
		return {
			content: "",
			truncated: true,
			truncatedBy: "bytes",
			totalLines,
			totalBytes,
			outputLines: 0,
			outputBytes: 0,
			lastLinePartial: false,
			firstLineExceedsLimit: true,
			maxLines,
			maxBytes,
		};
	}

	// Collect complete lines that fit
	let outputBytesCount = 0;
	let outputLines = 0;
	let outputEnd = 0;
	let lineStart = 0;
	let truncatedBy: "lines" | "bytes" = "lines";

	for (let lineIndex = 0; lineIndex < totalLines && lineIndex < maxLines; lineIndex++) {
		const newlineIndex = content.indexOf("\n", lineStart);
		const lineEnd = newlineIndex === -1 ? content.length : newlineIndex;
		const line = content.slice(lineStart, lineEnd);
		const lineBytes = Buffer.byteLength(line, "utf-8") + (lineIndex > 0 ? 1 : 0); // +1 for newline

		if (outputBytesCount + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			break;
		}

		outputBytesCount += lineBytes;
		outputLines++;
		outputEnd = lineEnd;
		lineStart = lineEnd + 1;
	}

	// If we exited due to line limit
	if (outputLines >= maxLines && outputBytesCount <= maxBytes) {
		truncatedBy = "lines";
	}

	const outputContent = detachTruncatedString(content.slice(0, outputEnd));
	const finalOutputBytes = Buffer.byteLength(outputContent, "utf-8");

	return {
		content: outputContent,
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines,
		outputBytes: finalOutputBytes,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
		maxLines,
		maxBytes,
	};
}

/**
 * Truncate content from the tail (keep last N lines/bytes).
 * Suitable for bash output where you want to see the end (errors, final results).
 *
 * May return partial first line if the last line of original content exceeds byte limit.
 */
export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const totalLines = countTruncationLines(content);

	// Check if no truncation needed
	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return {
			content,
			truncated: false,
			truncatedBy: null,
			totalLines,
			totalBytes,
			outputLines: totalLines,
			outputBytes: totalBytes,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
			maxLines,
			maxBytes,
		};
	}

	// Work backwards from the end
	const contentEnd = content.endsWith("\n") ? content.length - 1 : content.length;
	let lineEnd = contentEnd;
	let outputStart = contentEnd;
	let outputBytesCount = 0;
	let outputLines = 0;
	let truncatedBy: "lines" | "bytes" = "lines";
	let lastLinePartial = false;
	let partialLine: string | undefined;

	for (let lineIndex = totalLines - 1; lineIndex >= 0 && outputLines < maxLines; lineIndex--) {
		const lineStart = lineEnd === 0 ? 0 : content.lastIndexOf("\n", lineEnd - 1) + 1;
		const line = content.slice(lineStart, lineEnd);
		const lineBytes = Buffer.byteLength(line, "utf-8") + (outputLines > 0 ? 1 : 0); // +1 for newline

		if (outputBytesCount + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			// Keep the upstream blank-tail edge on the bounded scan: if this line exceeds the limit
			// and nothing, or only blank lines, come after it, take the end of the line so the output
			// is not just those blank lines.
			const keptSuffix = content.slice(outputStart, contentEnd);
			const remainingBytes = maxBytes - outputBytesCount - (outputLines > 0 ? 1 : 0);
			if (
				outputLines === 0 ||
				(!isBlankLine(line) && keptSuffix.trim().length === 0 && remainingBytes > 0)
			) {
				partialLine = truncateStringToBytesFromEnd(line, remainingBytes);
				outputBytesCount +=
					lineBytes - Buffer.byteLength(line, "utf-8") + Buffer.byteLength(partialLine, "utf-8");
				outputLines++;
				lastLinePartial = true;
			}
			break;
		}

		outputBytesCount += lineBytes;
		outputLines++;
		outputStart = lineStart;
		lineEnd = lineStart - 1;
	}

	// If we exited due to line limit
	if (outputLines >= maxLines && outputBytesCount <= maxBytes) {
		truncatedBy = "lines";
	}

	const keptSuffix = content.slice(outputStart, contentEnd);
	const outputContent = lastLinePartial
		? keptSuffix.length > 0
			? detachTruncatedString(`${partialLine ?? ""}\n${keptSuffix}`)
			: (partialLine ?? "")
		: detachTruncatedString(keptSuffix);
	const finalOutputBytes = Buffer.byteLength(outputContent, "utf-8");

	return {
		content: outputContent,
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines,
		outputBytes: finalOutputBytes,
		lastLinePartial,
		firstLineExceedsLimit: false,
		maxLines,
		maxBytes,
	};
}

/**
 * Truncate a string to fit within a byte limit (from the end).
 * Handles multi-byte UTF-8 characters correctly.
 */
function truncateStringToBytesFromEnd(str: string, maxBytes: number): string {
	const buf = Buffer.from(str, "utf-8");
	if (buf.length <= maxBytes) {
		return str;
	}

	// Start from the end, skip maxBytes back
	let start = buf.length - maxBytes;

	// Find a valid UTF-8 boundary (start of a character)
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
		start++;
	}

	return buf.slice(start).toString("utf-8");
}

/**
 * Truncate a single line to max characters, adding [truncated] suffix.
 * Used for grep match lines.
 */
export function truncateLine(
	line: string,
	maxChars: number = GREP_MAX_LINE_LENGTH,
): { text: string; wasTruncated: boolean } {
	if (line.length <= maxChars) {
		return { text: line, wasTruncated: false };
	}
	return { text: `${sliceHead(line, maxChars)}... [truncated]`, wasTruncated: true };
}

/** Returns at most the first `maxUnits` UTF-16 code units of `text`, without splitting a surrogate pair. */
export function sliceHead(text: string, maxUnits: number): string {
	const end = Math.max(0, maxUnits);
	// A lone high surrogate before the cut would be invalid UTF-16; keep the whole character out instead.
	return isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))
		? text.slice(0, end - 1)
		: text.slice(0, end);
}

/** Returns at most the last `maxUnits` UTF-16 code units of `text`, without splitting a surrogate pair. */
export function sliceTail(text: string, maxUnits: number): string {
	if (maxUnits <= 0) return "";
	const start = Math.max(0, text.length - maxUnits);
	return isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))
		? text.slice(start + 1)
		: text.slice(start);
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}
