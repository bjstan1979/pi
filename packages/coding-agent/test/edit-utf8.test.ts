import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEditTool } from "../src/core/tools/edit.ts";
import { computeEditsDiff } from "../src/core/tools/edit-diff.ts";

const editTool = createEditTool(process.cwd());

describe("edit UTF-8", () => {
	let testDir: string;

	afterEach(() => {
		rmSync(testDir, { recursive: true, force: true });
	});

	it("rejects invalid UTF-8 without writing, including the preview", async () => {
		testDir = join(tmpdir(), `edit-utf8-invalid-${Date.now()}`);
		mkdirSync(testDir);
		const testFile = join(testDir, "invalid.txt");
		const original = Buffer.concat([
			Buffer.from("keep "),
			Buffer.from([0xff, 0xfe]),
			Buffer.from(" tail\nedit me\n"),
		]);
		writeFileSync(testFile, original);

		await expect(
			editTool.execute("invalid-utf8", {
				path: testFile,
				edits: [{ oldText: "edit me", newText: "edited" }],
			}),
		).rejects.toThrow(`Could not edit file: ${testFile}. File is not valid UTF-8.`);
		expect(readFileSync(testFile).equals(original)).toBe(true);

		await expect(computeEditsDiff(testFile, [{ oldText: "edit me", newText: "edited" }], testDir)).resolves.toEqual({
			error: `Could not edit file: ${testFile}. File is not valid UTF-8.`,
		});
		expect(readFileSync(testFile).equals(original)).toBe(true);
	});

	it("edits a file that already contains U+FFFD", async () => {
		testDir = join(tmpdir(), `edit-utf8-fffd-${Date.now()}`);
		mkdirSync(testDir);
		const testFile = join(testDir, "fffd.txt");
		writeFileSync(testFile, Buffer.from("keep \uFFFD\nedit me\n", "utf-8"));

		await editTool.execute("fffd", { path: testFile, edits: [{ oldText: "edit me", newText: "edited" }] });

		expect(readFileSync(testFile).equals(Buffer.from("keep \uFFFD\nedited\n", "utf-8"))).toBe(true);
	});

	it("preserves a BOM, CJK text, and CRLF", async () => {
		testDir = join(tmpdir(), `edit-utf8-bom-${Date.now()}`);
		mkdirSync(testDir);
		const testFile = join(testDir, "bom.txt");
		writeFileSync(testFile, Buffer.from("\uFEFF\u7B2C\u4E00\u884C\r\n\u7B2C\u4E8C\u884C\r\n", "utf-8"));

		await editTool.execute("bom-cjk", {
			path: testFile,
			edits: [{ oldText: "\u7B2C\u4E8C\u884C", newText: "\u6539\u597D" }],
		});

		expect(readFileSync(testFile).equals(Buffer.from("\uFEFF\u7B2C\u4E00\u884C\r\n\u6539\u597D\r\n", "utf-8"))).toBe(
			true,
		);
	});
});
