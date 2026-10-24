import { execPath } from "node:process";
import { describe, expect, it } from "vitest";
import { execCommand } from "../src/core/exec.ts";

// Regression for the 2026-10-24 Invalid string length crash in pi.exec's
// Socket data handler. Exercise the safety boundary, not V8's ~512 MiB limit.
const LIMIT = 16 * 1024 * 1024;
const run = (script: string, options = {}) => execCommand(execPath, ["-e", script], process.cwd(), options);
const diagnostic = /pi\.exec.*output exceeded.*incomplete/i;

describe("execCommand bounded output", () => {
	it("preserves ordinary stdout, stderr and nonzero exit codes", async () => {
		const result = await run('process.stdout.write("hello");process.stderr.write("warning");process.exitCode=7');
		expect(result).toEqual({ stdout: "hello", stderr: "warning", code: 7, killed: false, truncated: false });
	});

	it("accepts exactly the limit without truncating", async () => {
		const result = await run(`process.stdout.write(Buffer.alloc(${LIMIT}, 120))`);
		expect(result.stdout.length).toBe(LIMIT);
		expect(result.stderr).toBe("");
		expect(result.code).toBe(0);
		expect(result.killed).toBe(false);
	});

	for (const stream of ["stdout", "stderr"]) {
		it(`fails closed on oversized ${stream}`, async () => {
			const result = await run(`process.${stream}.write(Buffer.alloc(${LIMIT + 65536}, 120))`);
			expect(result.code).not.toBe(0);
			expect(result.killed).toBe(true);
			expect(result.stderr).toMatch(diagnostic);
			expect(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(LIMIT + 512);
		});
	}

	it("shares the budget between stdout and stderr", async () => {
		const result = await run(
			`process.stdout.write(Buffer.alloc(${LIMIT / 2},120),()=>process.stderr.write(Buffer.alloc(${LIMIT / 2 + 1},121)))`,
		);
		expect(result.code).not.toBe(0);
		expect(result.killed).toBe(true);
		expect(result.stderr).toMatch(diagnostic);
		expect(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(LIMIT + 512);
	});

	it("decodes UTF-8 after concatenating chunks", async () => {
		const result = await run(
			'const b=Buffer.from("中😀文");process.stdout.write(b.subarray(0,2));setTimeout(()=>process.stdout.write(b.subarray(2)),30)',
		);
		expect(result.stdout).toBe("中😀文");
		expect(result.code).toBe(0);
	});

	it("does not spawn when already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await run('process.stdout.write("must not run")', { signal: controller.signal });
		expect(result.killed).toBe(true);
		expect(result.code).not.toBe(0);
		expect(result.stdout).toBe("");
	});

	it("times out and escalates when SIGTERM is ignored", async () => {
		const started = Date.now();
		const result = await run('process.on("SIGTERM",()=>{});setInterval(()=>{},1000)', { timeout: 300 });
		expect(result.killed).toBe(true);
		expect(result.code).not.toBe(0);
		expect(Date.now() - started).toBeLessThan(8000);
	}, 10000);
});
