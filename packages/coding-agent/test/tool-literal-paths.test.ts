import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFindTool } from "../src/core/tools/find.ts";
import { createGrepTool } from "../src/core/tools/grep.ts";
import { createLsTool } from "../src/core/tools/ls.ts";
import { createReadTool } from "../src/core/tools/read.ts";
import { createWriteTool } from "../src/core/tools/write.ts";

function text(result: { content?: Array<{ type: string; text?: string }> }): string {
	return (
		result.content
			?.filter((block) => block.type === "text")
			.map((block) => block.text ?? "")
			.join("\n") ?? ""
	);
}

describe("literal Unicode-space tool paths", () => {
	let testDir: string;

	beforeEach(() => {
		testDir = join(tmpdir(), `tool-literal-paths-${Date.now()}-${Math.random().toString(16).slice(2)}`);
		mkdirSync(testDir);
	});

	afterEach(() => {
		rmSync(testDir, { recursive: true, force: true });
	});

	it("writes NBSP and U+3000 paths without overwriting ASCII twins", async () => {
		writeFileSync(join(testDir, "twin name.txt"), "ascii-body");
		writeFileSync(join(testDir, "ideo name.txt"), "ascii-ideo");
		const writeTool = createWriteTool(testDir);

		await writeTool.execute("write-nbsp", { path: "twin\u00A0name.txt", content: "nbsp-body" });
		await writeTool.execute("write-ideo", { path: "ideo\u3000name.txt", content: "ideo-body" });

		expect(readFileSync(join(testDir, "twin name.txt"), "utf-8")).toBe("ascii-body");
		expect(readFileSync(join(testDir, "ideo name.txt"), "utf-8")).toBe("ascii-ideo");
		expect(readFileSync(join(testDir, "twin\u00A0name.txt"), "utf-8")).toBe("nbsp-body");
		expect(readFileSync(join(testDir, "ideo\u3000name.txt"), "utf-8")).toBe("ideo-body");
	});

	it("reads, greps, and lists the literal twin rather than the ASCII file", async () => {
		writeFileSync(join(testDir, "twin name.txt"), "ascii-body");
		writeFileSync(join(testDir, "twin\u00A0name.txt"), "nbsp-body");
		writeFileSync(join(testDir, "ideo name.txt"), "ascii-ideo");
		writeFileSync(join(testDir, "ideo\u3000name.txt"), "ideo-body");
		mkdirSync(join(testDir, "list name"));
		mkdirSync(join(testDir, "list\u00A0name"));
		mkdirSync(join(testDir, "list\u3000name"));
		writeFileSync(join(testDir, "list name", "ascii-entry.txt"), "a");
		writeFileSync(join(testDir, "list\u00A0name", "nbsp-entry.txt"), "n");
		writeFileSync(join(testDir, "list\u3000name", "ideo-entry.txt"), "i");

		const readTool = createReadTool(testDir);
		expect(text(await readTool.execute("read-nbsp", { path: "twin\u00A0name.txt" }))).toBe("nbsp-body");
		expect(text(await readTool.execute("read-ideo", { path: "ideo\u3000name.txt" }))).toBe("ideo-body");

		const grepTool = createGrepTool(testDir);
		const nbspGrep = await grepTool.execute("grep-nbsp", {
			pattern: "nbsp-body",
			path: "twin\u00A0name.txt",
			literal: true,
		});
		expect(text(nbspGrep)).toContain("nbsp-body");
		expect(text(nbspGrep)).not.toContain("ascii-body");
		const ideoGrep = await grepTool.execute("grep-ideo", {
			pattern: "ideo-body",
			path: "ideo\u3000name.txt",
			literal: true,
		});
		expect(text(ideoGrep)).toContain("ideo-body");
		expect(text(ideoGrep)).not.toContain("ascii-ideo");

		const lsTool = createLsTool(testDir);
		expect(text(await lsTool.execute("ls-nbsp", { path: "list\u00A0name" }))).toBe("nbsp-entry.txt");
		expect(text(await lsTool.execute("ls-ideo", { path: "list\u3000name" }))).toBe("ideo-entry.txt");
	});

	it("finds inside the literal directory rather than the ASCII twin", async () => {
		mkdirSync(join(testDir, "find name"));
		mkdirSync(join(testDir, "find\u00A0name"));
		mkdirSync(join(testDir, "find\u3000name"));
		writeFileSync(join(testDir, "find name", "ascii-entry.txt"), "a");
		writeFileSync(join(testDir, "find\u00A0name", "nbsp-entry.txt"), "n");
		writeFileSync(join(testDir, "find\u3000name", "ideo-entry.txt"), "i");
		const searched: string[] = [];
		const findTool = createFindTool(testDir, {
			operations: {
				exists: (absolutePath) => existsSync(absolutePath),
				glob: (_pattern, cwd) => {
					searched.push(cwd);
					return readdirSync(cwd);
				},
			},
		});

		expect(text(await findTool.execute("find-nbsp", { pattern: "*.txt", path: "find\u00A0name" }))).toBe(
			"nbsp-entry.txt",
		);
		expect(text(await findTool.execute("find-ideo", { pattern: "*.txt", path: "find\u3000name" }))).toBe(
			"ideo-entry.txt",
		);
		expect(searched).toEqual([join(testDir, "find\u00A0name"), join(testDir, "find\u3000name")]);
	});

	it("still reads a macOS screenshot through the narrow-space fallback when the literal path is missing", async () => {
		const macosName = "Screenshot 2024-01-01 at 10.00.00\u202FAM.png";
		const userName = "Screenshot 2024-01-01 at 10.00.00 AM.png";
		writeFileSync(join(testDir, macosName), "macos-shot");
		const readTool = createReadTool(testDir);

		expect(text(await readTool.execute("shot", { path: userName }))).toBe("macos-shot");
	});

	it("reads each screenshot space variant when both files exist", async () => {
		const macosName = "Screenshot 2024-01-01 at 10.00.00\u202FAM.png";
		const userName = "Screenshot 2024-01-01 at 10.00.00 AM.png";
		writeFileSync(join(testDir, macosName), "macos-shot");
		writeFileSync(join(testDir, userName), "literal-shot");
		const readTool = createReadTool(testDir);

		expect(text(await readTool.execute("literal-shot", { path: userName }))).toBe("literal-shot");
		expect(text(await readTool.execute("macos-shot", { path: macosName }))).toBe("macos-shot");
	});
});
