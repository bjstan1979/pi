import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEditTool } from "../src/core/tools/edit.ts";
import { applyEditsToNormalizedContent } from "../src/core/tools/edit-diff.ts";

const editTool = createEditTool(process.cwd());

function apply(content: string, edits: Array<{ oldText: string; newText: string }>): string {
	return applyEditsToNormalizedContent(content, edits, "f.txt").newContent;
}

describe("edit match space", () => {
	it("keeps a unique exact match when a ligature twin exists", () => {
		const content = "The file is here.\nThe \uFB01le is here.\n";

		expect(apply(content, [{ oldText: "The file is here.", newText: "ASCII" }])).toBe(
			"ASCII\nThe \uFB01le is here.\n",
		);
		expect(apply(content, [{ oldText: "The \uFB01le is here.", newText: "LIG" }])).toBe("The file is here.\nLIG\n");
	});

	it("keeps a unique exact match when an NBSP twin exists", () => {
		const content = "hello world\nhello\u00A0world\n";

		expect(apply(content, [{ oldText: "hello world", newText: "ASCII" }])).toBe("ASCII\nhello\u00A0world\n");
		expect(apply(content, [{ oldText: "hello\u00A0world", newText: "NBSP" }])).toBe("hello world\nNBSP\n");
	});

	it("still fuzzy-matches when no exact occurrence exists", () => {
		expect(apply("hello\u00A0world\nkeep\u00A0me\n", [{ oldText: "hello world", newText: "HI" }])).toBe(
			"HI\nkeep\u00A0me\n",
		);
	});

	it("rejects a real exact duplicate and a real fuzzy duplicate", () => {
		expect(() => apply("file\nfile\n", [{ oldText: "file", newText: "X" }])).toThrow(/Found 2 occurrences/);
		expect(() => apply("hello\u00A0world\nhello\u3000world\n", [{ oldText: "hello world", newText: "X" }])).toThrow(
			/Found 2 occurrences/,
		);
	});

	it("does not treat a combining character and its precomposed twin as the same exact match", () => {
		const content = "cafe\u0301\ncaf\u00E9\n";

		expect(apply(content, [{ oldText: "caf\u00E9", newText: "COFFEE" }])).toBe("cafe\u0301\nCOFFEE\n");
		expect(apply(content, [{ oldText: "cafe\u0301", newText: "DECOMP" }])).toBe("DECOMP\ncaf\u00E9\n");
	});

	it("does not let a fuzzy edit in the same batch move or widen an exact selection", () => {
		const content = "file\n\uFB01le\nquote\u2018x\u2019\nkeep\u00A0this exact\n";

		expect(
			apply(content, [
				{ oldText: "\uFB01le", newText: "LIG" },
				{ oldText: "'x'", newText: "Q" },
				{ oldText: "exact", newText: "EXACT" },
			]),
		).toBe("file\nLIG\nquoteQ\nkeep\u00A0this EXACT\n");
	});

	it("keeps bytes outside an exact match when another edit is fuzzy", () => {
		const content = "keep\u00A0this exact\nquote\u2018x\u2019\n";

		expect(
			apply(content, [
				{ oldText: "exact", newText: "EXACT" },
				{ oldText: "'x'", newText: "Q" },
			]),
		).toBe("keep\u00A0this EXACT\nquoteQ\n");
	});

	it("matches a unique cross-line exact edit without counting its compatibility twin", () => {
		const content = "alpha\nbeta \uFB01le\ngamma\nalpha\nbeta file\ngamma\n";

		expect(apply(content, [{ oldText: "beta \uFB01le\ngamma", newText: "LIG\nDONE" }])).toBe(
			"alpha\nLIG\nDONE\nalpha\nbeta file\ngamma\n",
		);
	});

	it("preserves untouched Unicode lines around a cross-line fuzzy edit", () => {
		const content = "keep\u00A0me\nfoo   \nbar\nuntouched\u00A0line\n";

		expect(apply(content, [{ oldText: "foo\nbar", newText: "FOO\nBAR" }])).toBe(
			"keep\u00A0me\nFOO\nBAR\nuntouched\u00A0line\n",
		);
	});

	it("applies a cross-line fuzzy edit without rewriting an exact edit's line", () => {
		const content = "prefix\u00A0 keep exact\nfoo   \nbar\n";

		expect(
			apply(content, [
				{ oldText: "exact", newText: "EXACT" },
				{ oldText: "foo\nbar", newText: "FOO\nBAR" },
			]),
		).toBe("prefix\u00A0 keep EXACT\nFOO\nBAR\n");
	});

	it("applies disjoint exact and fuzzy edits on one line instead of rejecting the widened line", () => {
		const content = "hello world   \nkeep\u00A0me\n";
		const edits = [
			{ oldText: "hello", newText: "hi" },
			{ oldText: "world\n", newText: "WORLD\n" },
		];

		expect(apply(content, edits)).toBe("hi WORLD\nkeep\u00A0me\n");
		expect(apply(content, [...edits].reverse())).toBe("hi WORLD\nkeep\u00A0me\n");
		expect(
			apply("exact word\u00A0here\n", [
				{ oldText: "exact", newText: "EXACT" },
				{ oldText: "word here", newText: "WORDS" },
			]),
		).toBe("EXACT WORDS\n");
	});

	it("maps an exact span after a fuzzy span on the same line without searching for a twin", () => {
		expect(
			apply("\u2018quoted\u2019 exact\nkeep\u00A0me\n", [
				{ oldText: "exact", newText: "EXACT" },
				{ oldText: "'quoted'", newText: "Q" },
			]),
		).toBe("Q EXACT\nkeep\u00A0me\n");
	});

	it("keeps a same-line ligature exact when the ASCII twin is the fuzzy edit", () => {
		expect(
			apply("\uFB01le file   \nkeep\u00A0me\n", [
				{ oldText: "\uFB01le", newText: "LIG" },
				{ oldText: "file\n", newText: "FILE\n" },
			]),
		).toBe("LIG FILE\nkeep\u00A0me\n");
	});

	it("keeps a same-line NBSP exact when the ASCII twin is the fuzzy edit", () => {
		expect(
			apply("hello\u00A0world hello world   \nkeep\u00A0me\n", [
				{ oldText: "hello\u00A0world", newText: "NBSP" },
				{ oldText: "hello world\n", newText: "ASCII\n" },
			]),
		).toBe("NBSP ASCII\nkeep\u00A0me\n");
	});

	it("rejects a real same-line character overlap without applying either edit", () => {
		expect(() =>
			apply("hello world   \nkeep\u00A0me\n", [
				{ oldText: "hello world", newText: "X" },
				{ oldText: "world\n", newText: "WORLD\n" },
			]),
		).toThrow(/overlap/);
	});

	describe("tool bytes", () => {
		let testDir: string;

		afterEach(() => {
			rmSync(testDir, { recursive: true, force: true });
		});

		it("writes a same-line mixed batch without changing the BOM, CRLF, or untouched NBSP line", async () => {
			testDir = join(tmpdir(), `edit-match-space-same-line-${Date.now()}`);
			mkdirSync(testDir);
			const testFile = join(testDir, "same-line.txt");
			const original = Buffer.from("\uFEFFhello world   \r\nkeep\u00A0me\r\n", "utf-8");
			writeFileSync(testFile, original);

			await editTool.execute("same-line-mixed", {
				path: testFile,
				edits: [
					{ oldText: "world\n", newText: "WORLD\n" },
					{ oldText: "hello", newText: "hi" },
				],
			});

			expect(readFileSync(testFile).equals(Buffer.from("\uFEFFhi WORLD\r\nkeep\u00A0me\r\n", "utf-8"))).toBe(true);
		});

		it("does not write when same-line exact and fuzzy selections truly overlap", async () => {
			testDir = join(tmpdir(), `edit-match-space-overlap-${Date.now()}`);
			mkdirSync(testDir);
			const testFile = join(testDir, "overlap.txt");
			const original = Buffer.from("hello world   \nkeep\u00A0me\n");
			writeFileSync(testFile, original);

			await expect(
				editTool.execute("same-line-overlap", {
					path: testFile,
					edits: [
						{ oldText: "hello world", newText: "X" },
						{ oldText: "world\n", newText: "WORLD\n" },
					],
				}),
			).rejects.toThrow(/overlap/);
			expect(readFileSync(testFile).equals(original)).toBe(true);
		});

		it("writes the exact splice and the fuzzy lines without changing untouched CRLF bytes", async () => {
			testDir = join(tmpdir(), `edit-match-space-${Date.now()}`);
			mkdirSync(testDir);
			const testFile = join(testDir, "mixed.txt");
			writeFileSync(testFile, Buffer.from("keep\u00A0exact\r\nfoo   \r\nbar\r\n"));

			await editTool.execute("mixed-crlf", {
				path: testFile,
				edits: [
					{ oldText: "exact", newText: "EXACT" },
					{ oldText: "foo\nbar", newText: "FOO\nBAR" },
				],
			});

			expect(readFileSync(testFile).equals(Buffer.from("keep\u00A0EXACT\r\nFOO\r\nBAR\r\n"))).toBe(true);
		});

		it("does not write when a mixed batch has a real fuzzy duplicate", async () => {
			testDir = join(tmpdir(), `edit-match-space-atomic-${Date.now()}`);
			mkdirSync(testDir);
			const testFile = join(testDir, "atomic.txt");
			const original = "exact\nhello\u00A0world\nhello\u3000world\n";
			writeFileSync(testFile, original);

			await expect(
				editTool.execute("mixed-duplicate", {
					path: testFile,
					edits: [
						{ oldText: "exact", newText: "EXACT" },
						{ oldText: "hello world", newText: "HI" },
					],
				}),
			).rejects.toThrow(/Found 2 occurrences/);
			expect(readFileSync(testFile, "utf-8")).toBe(original);
		});
	});
});
