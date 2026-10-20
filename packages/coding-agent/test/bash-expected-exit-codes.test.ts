import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { type BashOperations, type BashToolOutput, createBashTool } from "../src/core/tools/bash.ts";

function stubOperations(result: { exitCode: number | null; exitSignal?: string | null }): BashOperations {
	return {
		exec: async (_command, _cwd, { onData }) => {
			onData(Buffer.from("out", "utf-8"));
			return result;
		},
	};
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

const testDir = process.cwd();

async function run(
	result: { exitCode: number | null; exitSignal?: string | null },
	input: { command: string; expected_exit_codes?: number[] },
) {
	const tool = createBashTool(testDir, { operations: stubOperations(result) });
	return tool.execute("call-expected-exit", input);
}

describe("bash expected_exit_codes", () => {
	it("treats a declared non-zero exit code as a successful result", async () => {
		const result = await run({ exitCode: 1 }, { command: "grep zzz file", expected_exit_codes: [1] });

		expect(result.isError).toBeUndefined();
		expect(textOf(result)).toBe("out\n\nExit code 1 (declared expected)");
		expect(result.structuredContent).toMatchObject({ exit_code: 1 });
	});

	it("keeps an undeclared non-zero exit code an error", async () => {
		const result = await run({ exitCode: 1 }, { command: "grep zzz file" });

		expect(result.isError).toBe(true);
		expect(textOf(result)).toBe("out\n\nCommand exited with code 1");
	});

	it("keeps a non-zero exit code outside the declaration an error", async () => {
		const result = await run({ exitCode: 2 }, { command: "grep zzz missing", expected_exit_codes: [1] });

		expect(result.isError).toBe(true);
		expect(textOf(result)).toBe("out\n\nCommand exited with code 2");
		expect(result.structuredContent).toMatchObject({ exit_code: 2 });
	});

	it("treats exit 0 as success even when other codes are declared", async () => {
		const result = await run({ exitCode: 0 }, { command: "grep -q READY file", expected_exit_codes: [1] });

		expect(result.isError).toBeUndefined();
		expect(textOf(result)).toBe("out");
		expect(result.structuredContent).toMatchObject({ exit_code: 0 });
	});

	it("never treats a signal termination as expected", async () => {
		// 137 cannot be declared through the schema; this guards the implementation if it ever could.
		const result = await run(
			{ exitCode: 137, exitSignal: "SIGKILL" },
			{ command: "sleep 30", expected_exit_codes: [137] },
		);

		expect(result.isError).toBe(true);
		expect(textOf(result)).toBe("out\n\nCommand exited with code 137");
	});

	it("applies the declaration to a real shell command", async () => {
		const tool = createBashTool(testDir);
		const declared = await tool.execute("call-real-1", { command: "exit 1", expected_exit_codes: [1] });
		const undeclared = await tool.execute("call-real-2", { command: "exit 1" });

		expect(declared.isError).toBeUndefined();
		expect((declared.structuredContent as BashToolOutput).exit_code).toBe(1);
		expect(undeclared.isError).toBe(true);
	});

	it("declares only codes 0-125", () => {
		const tool = createBashTool(testDir);
		const check = (expected_exit_codes: unknown) =>
			Value.Check(tool.parameters, { command: "true", expected_exit_codes });

		expect(check([1])).toBe(true);
		expect(check([0, 1, 2])).toBe(true);
		expect(check([125])).toBe(true);
		expect(check([126])).toBe(false);
		expect(check([127])).toBe(false);
		expect(check([137])).toBe(false);
		expect(check([255])).toBe(false);
		expect(check([])).toBe(false);
		expect(check([1, 1])).toBe(false);
		expect(check(Array.from({ length: 17 }, (_, index) => index + 1))).toBe(false);
	});

	// Mirrors test/tools.test.ts ("should report signal-killed commands as errors while preserving
	// partial output"), which cannot run in a checkout without the generated model JSON files.
	// The declared-code path must not change the message or the error state of a signal kill.
	it.skipIf(process.platform === "win32")("keeps the signal message and error state for a real kill", async () => {
		const tool = createBashTool(testDir);
		const result = await tool.execute("call-real-signal", {
			command: "printf 'before-kill\\n'; kill -KILL $$",
			expected_exit_codes: [137],
		});

		expect(result.isError).toBe(true);
		expect(textOf(result)).toMatch(/before-kill\s+Command exited with code 137$/);
	});
});
