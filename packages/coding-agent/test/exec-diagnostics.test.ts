import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { execCommand } from "../src/core/exec.ts";
import { createExecDiagnostic } from "../src/core/exec-diagnostics.ts";

const directory = mkdtempSync(join(tmpdir(), "pi-exec-diagnostics-"));
const readLog = () =>
	readdirSync(directory)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => readFileSync(join(directory, name), "utf8"))
		.join("");
const run = (script: string, options = {}) => execCommand(process.execPath, ["-e", script], process.cwd(), options);
afterEach(() => vi.unstubAllEnvs());
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("opt-in exec diagnostics", () => {
	it("is disabled by default and writes nothing", async () => {
		vi.stubEnv("PI_EXEC_DIAGNOSTICS_DIR", undefined);
		expect(createExecDiagnostic(process.execPath)).toBeUndefined();
		expect((await run('process.stdout.write("ok")')).code).toBe(0);
		expect(readdirSync(directory)).toEqual([]);
	});

	it("ignores invalid, public, relative and symlink destinations without affecting execution", async () => {
		const link = `${directory}-link`;
		symlinkSync(directory, link);
		try {
			for (const destination of ["relative-log", join(directory, "missing"), tmpdir(), link]) {
				vi.stubEnv("PI_EXEC_DIAGNOSTICS_DIR", destination);
				expect(createExecDiagnostic(process.execPath)).toBeUndefined();
				expect((await run("process.exitCode=0")).code).toBe(0);
			}
			expect(readdirSync(directory)).toEqual([]);
		} finally {
			rmSync(link);
		}
	});

	it("records bounded metadata, never argv, environment, cwd or output", async () => {
		vi.stubEnv("PI_EXEC_DIAGNOSTICS_DIR", directory);
		vi.stubEnv("PI_EXEC_TEST_SECRET", "ENV_SECRET_123456");
		const result = await run(
			'process.stdout.write("STDOUT_SECRET_123456");process.stderr.write("STDERR_SECRET_123456");process.exitCode=7',
			{},
		);
		expect(result.code).toBe(7);
		const text = readLog();
		for (const secret of [
			"ENV_SECRET_123456",
			"STDOUT_SECRET_123456",
			"STDERR_SECRET_123456",
			process.cwd(),
			"process.stdout.write",
		])
			expect(text).not.toContain(secret);
		const records = text
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(records.map((record) => record.event)).toEqual(["start", "finish"]);
		expect(records[0].id).toBe(records[1].id);
		expect(records[1]).toMatchObject({ code: 7, killed: false, stdoutBytes: 20, stderrBytes: 20 });
		expect(records[0].caller.length).toBeGreaterThan(0);
		expect(records[0].caller.length).toBeLessThanOrEqual(6);
		for (const name of readdirSync(directory)) expect(statSync(join(directory, name)).mode & 0o777).toBe(0o600);
	});

	it("distinguishes timeout and pre-abort without logging command text", async () => {
		vi.stubEnv("PI_EXEC_DIAGNOSTICS_DIR", directory);
		await run("setInterval(()=>{},1000)", { timeout: 100 });
		const controller = new AbortController();
		controller.abort();
		await run('throw new Error("must not spawn")', { signal: controller.signal });
		const records = readLog()
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(records.filter((record) => record.event === "finish").map((record) => record.killReason)).toEqual([
			undefined,
			"timeout",
			"abort",
		]);
	});

	it("caps the process log at 1 MiB and keeps command execution working", async () => {
		vi.stubEnv("PI_EXEC_DIAGNOSTICS_DIR", directory);
		const diagnostic = createExecDiagnostic(process.execPath);
		expect(diagnostic).toBeDefined();
		for (let index = 0; index < 5000; index++)
			diagnostic?.("finish", { stdoutBytes: index, stderrBytes: 0, outputExceeded: false, code: 0 });
		const bytes = Buffer.byteLength(readLog());
		expect(bytes).toBeGreaterThan(1024 * 1024 - 2048);
		expect(bytes).toBeLessThanOrEqual(1024 * 1024);
		expect((await run('process.stdout.write("still works")')).stdout).toBe("still works");
		expect(Buffer.byteLength(readLog())).toBeLessThanOrEqual(1024 * 1024);
	});
});
