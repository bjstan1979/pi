import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type BashOperations, createBashTool } from "../src/core/tools/bash.ts";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";
import { formatSize } from "../src/core/tools/truncate.ts";

function text(result: { content?: Array<{ type: string; text?: string }> }): string {
	return (
		result.content
			?.filter((block) => block.type === "text")
			.map((block) => block.text ?? "")
			.join("\n") ?? ""
	);
}

describe("OutputAccumulator last line bytes", () => {
	let testDir: string;

	afterEach(() => {
		if (testDir) rmSync(testDir, { recursive: true, force: true });
	});

	it("keeps the completed line size when a later chunk is only a newline", () => {
		const output = new OutputAccumulator();
		output.append(Buffer.alloc(60000, 0x61));
		output.append(Buffer.from("\n"));
		output.finish();

		expect(output.getLastLineBytes()).toBe(60000);
	});

	it("adds bytes from earlier chunks to the line completed by a later chunk", () => {
		const output = new OutputAccumulator();
		output.append(Buffer.alloc(30000, 0x61));
		output.append(Buffer.alloc(30000, 0x61));
		output.append(Buffer.from("\n"));
		output.finish();

		expect(output.getLastLineBytes()).toBe(60000);
	});

	it("counts a UTF-8 line split across a character boundary", () => {
		const euros = Buffer.from("\u20AC".repeat(20000));
		expect(euros.length).toBe(60000);
		const output = new OutputAccumulator();
		output.append(euros.subarray(0, 10001));
		output.append(Buffer.concat([euros.subarray(10001), Buffer.from("\n")]));
		output.finish();

		expect(output.getLastLineBytes()).toBe(60000);
	});

	it("reports the open line when the output does not end on a newline", () => {
		const output = new OutputAccumulator();
		output.append(Buffer.alloc(60000, 0x61));
		output.append(Buffer.from("\nshort"));
		output.finish();

		expect(output.getLastLineBytes()).toBe(5);
	});

	it("reports the last completed line when one chunk contains several newlines", () => {
		const output = new OutputAccumulator();
		output.append(Buffer.from("hello"));
		output.append(Buffer.from(" world\nnext\n"));
		output.finish();

		expect(output.getLastLineBytes()).toBe(4);
	});

	it("tells bash the size of a 60000-byte line that ended in its own chunk", async () => {
		testDir = join(tmpdir(), `last-line-bytes-${Date.now()}`);
		mkdirSync(testDir);
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				onData(Buffer.alloc(30000, 0x61));
				onData(Buffer.alloc(30000, 0x61));
				onData(Buffer.from("\n"));
				return { exitCode: 0 };
			},
		};
		const bash = createBashTool(testDir, { operations });

		const result = await bash.execute("big-line", { command: "big-line" });

		expect(text(result)).toContain(`line is ${formatSize(60000)}`);
		expect(text(result)).not.toContain("line is 0B");
	});
});
