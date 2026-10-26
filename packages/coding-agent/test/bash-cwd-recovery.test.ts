import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createBashTool } from "../src/core/tools/bash.ts";

describe("bash cwd recovery", () => {
	it("recovers explicitly without silently changing the session directory", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-cwd-recovery-"));
		try {
			const missing = join(root, "removed");
			const tool = createBashTool(missing);
			await expect(tool.execute("missing", { command: "echo should-not-run" })).rejects.toThrow("Retry with cwd");
			const result = await tool.execute("recover", { command: "pwd", cwd: root });
			expect(result.content).toEqual([{ type: "text", text: `${await realpath(root)}\n` }]);
			await expect(tool.execute("still-missing", { command: "pwd" })).rejects.toThrow(
				"Working directory does not exist",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("resolves relative overrides against the session cwd and preserves hooks", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-cwd-relative-"));
		try {
			const child = join(root, "child");
			await mkdir(child);
			let observed = "";
			const tool = createBashTool(root, {
				spawnHook: (context) => {
					observed = context.cwd;
					return context;
				},
			});
			const result = await tool.execute("relative", { command: "pwd", cwd: "child" });
			expect(observed).toBe(child);
			expect(result.content).toEqual([{ type: "text", text: `${await realpath(child)}\n` }]);
			await expect(tool.execute("invalid", { command: "pwd", cwd: "absent" })).rejects.toThrow(
				"command has not run",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
