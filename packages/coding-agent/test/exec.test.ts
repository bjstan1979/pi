import { constants as bufferConstants } from "node:buffer";
import { describe, expect, it } from "vitest";
import { execCommand } from "../src/core/exec.ts";

// Downstream contract change (RT-012, commit de0c73d).
//
// Upstream bounds the combined stdout+stderr payload to exactly `maxBuffer` and
// emits nothing else on truncation. This tree deliberately keeps the byte payload
// within that budget but then appends one human-readable diagnostic line to
// `stderr` so a caller that never inspects `truncated` still learns the output is
// incomplete:
//
//   "\n[pi.exec] Command output exceeded <n> bytes; command terminated and
//    output is incomplete."
//
// That line is therefore outside the budget, which makes the raw combined byte
// length exceed `maxBuffer` on a truncated result. The allowance below is the
// same one this tree's own exec-output-limit.test.ts asserts (LIMIT + 512); it
// only ever applies when `truncated` is true, and every non-truncated case still
// asserts the exact byte count.
const TRUNCATION_NOTICE_SLACK_BYTES = 512;
const TRUNCATION_NOTICE =
	/\n\[pi\.exec\] Command output exceeded \d+ bytes; command terminated and output is incomplete\./;

describe("execCommand", () => {
	// Regression test for https://github.com/earendil-works/pi/issues/11085
	it("reports spawn errors in stderr", async () => {
		const result = await execCommand("pi-command-that-does-not-exist-11085", [], process.cwd());

		expect(result).toMatchObject({
			code: 1,
			killed: false,
			truncated: false,
			stdout: "",
		});
		expect(result.stderr).toMatch(/ENOENT/);
	});

	it("keeps stderr empty when a command exits silently", async () => {
		const result = await execCommand(process.execPath, ["-e", "process.exit(1)"], process.cwd());

		expect(result).toEqual({ stdout: "", stderr: "", code: 1, killed: false, truncated: false });
	});

	// Regression tests for https://github.com/earendil-works/pi/issues/11360
	it.each([
		-1,
		0.5,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		bufferConstants.MAX_STRING_LENGTH + 1,
	])("rejects invalid maxBuffer %s instead of attempting execution", async (maxBuffer) => {
		// A missing command normally resolves to a failed result; invalid options must reject instead.
		await expect(
			execCommand("pi-command-that-does-not-exist-11360", [], process.cwd(), { maxBuffer }),
		).rejects.toThrow(RangeError);
	});

	it.each([0, bufferConstants.MAX_STRING_LENGTH])("accepts maxBuffer boundary %s", async (maxBuffer) => {
		const result = await execCommand(process.execPath, ["-e", ""], process.cwd(), { maxBuffer });

		expect(result).toEqual({ stdout: "", stderr: "", code: 0, killed: false, truncated: false });
	});

	it("truncates all output when maxBuffer is zero", async () => {
		const result = await execCommand(process.execPath, ["-e", 'process.stdout.write("x")'], process.cwd(), {
			maxBuffer: 0,
		});

		// maxBuffer is 0, so the only content is the truncation notice on stderr.
		expect(result).toMatchObject({ stdout: "", truncated: true, killed: true });
		expect(result.stderr).toMatch(TRUNCATION_NOTICE);
		expect(result.code).not.toBe(0);
	});

	it("caps combined output at maxBuffer, terminates the command, and reports truncation", async () => {
		const script =
			'process.stderr.write("e".repeat(600)); process.stdout.write("o".repeat(600)); setInterval(() => process.stdout.write("x".repeat(1000)), 10);';
		const result = await execCommand(process.execPath, ["-e", script], process.cwd(), { maxBuffer: 1000 });

		expect(result).toMatchObject({ truncated: true, killed: true });
		expect(result.code).not.toBe(0);
		// Truncated payload stays capped; the diagnostic notice rides on top of it.
		expect(result.stderr).toMatch(TRUNCATION_NOTICE);
		const payloadBytes =
			Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr.replace(TRUNCATION_NOTICE, ""));
		expect(payloadBytes).toBe(1000);
		expect(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(
			1000 + TRUNCATION_NOTICE_SLACK_BYTES,
		);
	});

	// #11360: a byte cap must not turn a partial UTF-8 character into replacement output.
	it.each([
		["stdout", "€", 1, ""],
		["stderr", "€", 1, ""],
		["stdout", "a€🙂", 5, "a€"],
		["stderr", "a€🙂", 5, "a€"],
	] as const)(
		"keeps complete UTF-8 characters from %s output %s capped at %i bytes",
		async (stream, output, maxBuffer, expected) => {
			const script = `process.${stream}.write(${JSON.stringify(output)})`;
			const result = await execCommand(process.execPath, ["-e", script], process.cwd(), { maxBuffer });

			// The captured prefix on the written stream is exact UTF-8. When the
			// truncation happened on stderr the notice is appended to that same
			// capture, so strip it before comparing the payload.
			const captured = result[stream].replace(TRUNCATION_NOTICE, "");
			expect(captured).toBe(expected);
			expect(result.truncated).toBe(true);
			expect(result.killed).toBe(true);
			expect(result.stderr).toMatch(TRUNCATION_NOTICE);
			expect(result.code).not.toBe(0);
			const stderrPayload = result.stderr.replace(TRUNCATION_NOTICE, "");
			const payloadBytes = Buffer.byteLength(result.stdout) + Buffer.byteLength(stderrPayload);
			expect(payloadBytes).toBeLessThanOrEqual(maxBuffer);
			expect(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(
				maxBuffer + TRUNCATION_NOTICE_SLACK_BYTES,
			);
		},
	);

	it("still flushes incomplete UTF-8 at normal EOF when output was not truncated", async () => {
		const script = "process.stdout.write(Buffer.from([0xe2])); process.stderr.write(Buffer.from([0xf0]));";
		const result = await execCommand(process.execPath, ["-e", script], process.cwd());

		expect(result).toEqual({ stdout: "�", stderr: "�", code: 0, killed: false, truncated: false });
	});

	it("leaves output up to maxBuffer unchanged", async () => {
		const result = await execCommand(
			process.execPath,
			["-e", 'process.stdout.write("a".repeat(1000))'],
			process.cwd(),
			{
				maxBuffer: 1000,
			},
		);

		expect(result).toEqual({ stdout: "a".repeat(1000), stderr: "", code: 0, killed: false, truncated: false });
	});

	it.skipIf(process.platform === "win32")(
		"returns when a shell's child keeps writing after the shell is terminated",
		async () => {
			// SIGTERM kills only `sh`; `yes` keeps the output pipes open and writing.
			const result = await execCommand("sh", ["-c", "yes; echo done"], process.cwd(), { maxBuffer: 1000 });

			expect(result).toMatchObject({ killed: true, truncated: true });
			expect(result.stdout).toBe("y\n".repeat(500));
		},
		10_000,
	);

	// Regression tests for https://github.com/earendil-works/pi/issues/12088
	describe.skipIf(process.platform === "win32")("signal-terminated commands", () => {
		const idle = ["-e", "setInterval(() => {}, 1000)"];

		it("reports 128 + SIGTERM for a timeout", async () => {
			const result = await execCommand(process.execPath, idle, process.cwd(), { timeout: 100 });

			expect(result).toMatchObject({ code: 143, killed: true, truncated: false });
		});

		it("reports 128 + SIGTERM for an abort", async () => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 100);
			const result = await execCommand(process.execPath, idle, process.cwd(), { signal: controller.signal });

			expect(result).toMatchObject({ code: 143, killed: true, truncated: false });
		});

		it("reports 128 + the signal number for a command killed by someone else", async () => {
			// Not killed by pi, so `killed` is false and only the code tells this apart from success.
			const script = 'process.kill(process.pid, "SIGKILL")';
			const result = await execCommand(process.execPath, ["-e", script], process.cwd());

			expect(result).toMatchObject({ code: 137, killed: false, truncated: false });
		});
	});

	it.skipIf(process.platform === "win32")(
		"force-kills a command that ignores SIGTERM",
		async () => {
			// The handler is installed before the first write, so the kill triggered by maxBuffer
			// cannot arrive before the child ignores SIGTERM.
			const script = 'process.on("SIGTERM", () => {}); process.stdout.write("xx"); setInterval(() => {}, 1000);';
			const result = await execCommand(process.execPath, ["-e", script], process.cwd(), { maxBuffer: 1 });

			expect(result).toMatchObject({ stdout: "x", killed: true, truncated: true });
			expect(result.code).not.toBe(0);
		},
		15_000,
	);
});
