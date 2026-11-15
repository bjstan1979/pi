import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLsTool, type LsOperations } from "../src/core/tools/ls.ts";

function text(result: { content?: Array<{ type: string; text?: string }> }): string {
	return (
		result.content
			?.filter((block) => block.type === "text")
			.map((block) => block.text ?? "")
			.join("\n") ?? ""
	);
}

function mockOps(dir: string, names: string[], fail: (fullPath: string) => boolean): LsOperations {
	return {
		exists: async () => true,
		readdir: async () => names,
		stat: async (fullPath) => {
			if (fullPath === dir) return { isDirectory: () => true };
			if (fail(fullPath)) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
			return { isDirectory: () => fullPath.endsWith("subdir") };
		},
	};
}

describe("ls stat failure", () => {
	let testDir: string;

	afterEach(() => {
		if (testDir) rmSync(testDir, { recursive: true, force: true });
	});

	it("lists a dangling symlink instead of hiding it", async () => {
		testDir = join(tmpdir(), `ls-dangling-${Date.now()}`);
		mkdirSync(testDir);
		symlinkSync(join(testDir, "missing-target"), join(testDir, "dangling"));
		writeFileSync(join(testDir, "real.txt"), "x");
		mkdirSync(join(testDir, "subdir"));
		const tool = createLsTool(testDir);

		const output = text(await tool.execute("dangling", { path: testDir }));

		expect(output.split("\n")).toContain("dangling");
		expect(output.split("\n")).not.toContain("dangling/");
		expect(output).toContain("real.txt");
		expect(output).toContain("subdir/");
		expect(output).not.toBe("(empty directory)");
	});

	it("lists an EACCES entry without a directory suffix and does not report an empty directory", async () => {
		const dir = "/virtual-ls";
		const tool = createLsTool(dir, {
			operations: mockOps(dir, ["locked", "subdir", "plain.txt"], (fullPath) => fullPath.endsWith("locked")),
		});

		const result = await tool.execute("eacces", { path: dir });

		expect(text(result)).toBe("locked\nplain.txt\nsubdir/");
		expect(result.details).toBeUndefined();

		const onlyLocked = createLsTool(dir, {
			operations: mockOps(dir, ["locked"], (fullPath) => fullPath.endsWith("locked")),
		});
		expect(text(await onlyLocked.execute("only-locked", { path: dir }))).toBe("locked");
	});

	it("counts a stat failure toward the entry limit", async () => {
		const dir = "/virtual-ls-limit";
		const tool = createLsTool(dir, {
			operations: mockOps(dir, ["a-locked", "b-ok", "c-ok"], (fullPath) => fullPath.endsWith("a-locked")),
		});

		const result = await tool.execute("limit", { path: dir, limit: 1 });

		expect(text(result)).toBe("a-locked\n\n[1 entries limit reached. Use limit=2 for more]");
		expect(result.details).toEqual({ entryLimitReached: 1 });
	});
});
