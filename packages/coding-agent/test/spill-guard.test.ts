import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { type BashOperations, createBashTool } from "../src/core/tools/bash.ts";
import { isBenignLine, matchFailureEvidence, normalizeEvidence, SpillGuard } from "../src/core/tools/spill-guard.ts";

function getTextOutput(result: { content?: Array<{ type: string; text?: string }> }): string {
	return (
		result.content
			?.filter((block) => block.type === "text")
			.map((block) => block.text ?? "")
			.join("\n") ?? ""
	);
}

describe("SpillGuard Unit Tests", () => {
	it("detects bare token FAIL in runner outputs", () => {
		// Bare FAIL token as produced by Jest/Vitest/Go
		expect(matchFailureEvidence("FAIL tests/auth/login.spec.ts")).toBeGreaterThan(0);
		expect(matchFailureEvidence("FAIL src/index.test.ts (1.2s)")).toBeGreaterThan(0);
		expect(matchFailureEvidence("--- FAIL: TestAuth (0.01s)")).toBeGreaterThan(0);
		expect(matchFailureEvidence("FAIL: test_something (module.TestFoo)")).toBeGreaterThan(0);
	});

	it("detects ordinary failed/error patterns", () => {
		expect(matchFailureEvidence("ERROR: Cannot find module 'left-pad'")).toBeGreaterThan(0);
		expect(matchFailureEvidence("Error: connect ECONNREFUSED 127.0.0.1:5432")).toBeGreaterThan(0);
		expect(matchFailureEvidence("panic: runtime error: index out of range")).toBe(3);
		expect(matchFailureEvidence("fatal error: stdio.h: No such file or directory")).toBe(3);
		expect(matchFailureEvidence("Traceback (most recent call last):")).toBe(3);
		expect(matchFailureEvidence("TypeError: Cannot read properties of undefined")).toBe(3);
		expect(matchFailureEvidence("AssertionError: expected 200 to equal 500")).toBe(3);
		expect(matchFailureEvidence("segmentation fault (core dumped)")).toBe(3);
		expect(matchFailureEvidence("npm ERR! code ELIFECYCLE")).toBeGreaterThan(0);
		expect(matchFailureEvidence("error[E0308]: mismatched types")).toBeGreaterThan(0);
		expect(matchFailureEvidence("✖ 1 test failed")).toBeGreaterThan(0);
	});

	it("classifies clean output reports as benign (no false note for clean output)", () => {
		expect(isBenignLine("Tests: 50 passed, 0 failed, 50 total")).toBe(true);
		expect(matchFailureEvidence("Tests: 50 passed, 0 failed, 50 total")).toBe(0);

		expect(isBenignLine("test result: ok. 45 passed; 0 failed; 0 ignored")).toBe(true);
		expect(matchFailureEvidence("test result: ok. 45 passed; 0 failed; 0 ignored")).toBe(0);

		expect(isBenignLine("0 errors, 0 warnings")).toBe(true);
		expect(matchFailureEvidence("0 errors, 0 warnings")).toBe(0);

		expect(isBenignLine("No errors found.")).toBe(true);
		expect(matchFailureEvidence("No errors found.")).toBe(0);

		expect(isBenignLine("Completed without errors")).toBe(true);
		expect(matchFailureEvidence("Completed without errors")).toBe(0);
		expect(matchFailureEvidence("tests for error handling and failure recovery")).toBeGreaterThan(0);
		expect(matchFailureEvidence("tests for error handling and recovery")).toBe(0);

		expect(isBenignLine("PASS tests/auth.spec.ts (5 passed, 0 failed)")).toBe(true);
		expect(matchFailureEvidence("PASS tests/auth.spec.ts (5 passed, 0 failed)")).toBe(0);

		// But lines with non-zero failures must NOT be classified as benign
		expect(isBenignLine("Tests: 49 passed, 1 failed")).toBe(false);
		expect(matchFailureEvidence("Tests: 49 passed, 1 failed")).toBeGreaterThan(0);

		expect(isBenignLine("1 error, 0 warnings")).toBe(false);
		expect(matchFailureEvidence("1 error, 0 warnings")).toBeGreaterThan(0);
	});

	it("normalizes evidence to identify equivalent signatures", () => {
		const norm1 = normalizeEvidence("FAIL tests/auth.spec.ts (12ms)");
		const norm2 = normalizeEvidence("FAIL tests/auth.spec.ts (150ms)");
		expect(norm1).toBe(norm2);

		const addr1 = normalizeEvidence("Crash at 0x7fff5fbff8c0 in module");
		const addr2 = normalizeEvidence("Crash at 0x1234abcd in module");
		expect(addr1).toBe(addr2);
	});

	it("does not report duplicates when the visible tail already contains the evidence", () => {
		const guard = new SpillGuard();
		// Line 50 in omitted region:
		guard.processLine(50, "FAIL tests/auth/login.spec.ts");
		// Visible tail starts at line 100 and contains the same failure line
		const visibleContent = [
			"Running downstream tests...",
			"FAIL tests/auth/login.spec.ts",
			"Tests: 1 failed, 100 passed",
		].join("\n");

		const summary = guard.getSummary({
			totalLines: 102,
			startLine: 100,
			visibleContent,
		});

		expect(summary).toBeUndefined();
	});

	it("surfaces omitted evidence when visible tail contains only downstream or different errors", () => {
		const guard = new SpillGuard();
		// Line 98: Root cause
		guard.processLine(98, "ERROR: Cannot find module 'left-pad'");
		// Line 120: First test failure
		guard.processLine(120, "FAIL tests/auth.spec.ts");

		// Visible tail contains only downstream tests
		const visibleContent = [
			"FAIL tests/cart.spec.ts",
			"FAIL tests/checkout.spec.ts",
			"Tests: 900 failed, 100 passed",
		].join("\n");

		const summary = guard.getSummary({
			totalLines: 1500,
			startLine: 1000,
			visibleContent,
		});

		expect(summary).toBeDefined();
		expect(summary).toContain("ERROR: Cannot find module 'left-pad'");
		expect(summary).toContain("FAIL tests/auth.spec.ts");
		// Visible tail items should not be duplicated
		expect(summary).not.toContain("FAIL tests/cart.spec.ts");
	});

	it("bounds summary items and total length when omitted output contains many failures", () => {
		const guard = new SpillGuard();
		// Emit 200 distinct errors in the omitted region
		for (let i = 1; i <= 200; i++) {
			guard.processLine(i, `ERROR: failure code ${i} encountered in module`);
		}

		const summary = guard.getSummary({
			totalLines: 1000,
			startLine: 500,
			visibleContent: "Clean tail output\nDone",
		});

		expect(summary).toBeDefined();
		// Max items is 5
		const matchLines = summary!.split("\n").filter((l) => l.startsWith("  Line "));
		expect(matchLines.length).toBe(5);
		expect(summary).toContain("more failure lines in omitted output; see full log");
	});

	it("strictly bounds streaming memory candidate collection", () => {
		const guard = new SpillGuard();
		// Emit 10,000 distinct lines
		for (let i = 1; i <= 10000; i++) {
			guard.processLine(i, `ERROR: distinct anomaly #${i} detail`);
		}

		const summary = guard.getSummary({
			totalLines: 20000,
			startLine: 15000,
			visibleContent: "Clean tail",
		});

		expect(summary).toBeDefined();
		const lines = summary!.split("\n");
		expect(lines.length).toBeLessThan(10);
	});

	it("surfaces evidence hidden in the omitted prefix of one oversized line", () => {
		const guard = new SpillGuard();
		guard.processLine(1, `FATAL: root cause${"x".repeat(10_000)}`);
		const summary = guard.getSummary({
			totalLines: 1,
			startLine: 1,
			visibleContent: "x".repeat(100),
			firstVisibleLinePartial: true,
		});
		expect(summary).toContain("FATAL: root cause");
	});

	it("keeps at most one observation for one physical line", () => {
		const guard = new SpillGuard();
		guard.processLine(1, "ERROR: first bounded chunk");
		guard.processLine(1, "ERROR: later bounded chunk");
		const summary = guard.getSummary({ totalLines: 2, startLine: 2, visibleContent: "tail" });
		expect(summary?.match(/Line 1:/g)).toHaveLength(1);
		expect(summary).toContain("first bounded chunk");
	});
});

describe("SpillGuard Integration with Bash Tool", () => {
	it("surfaces bare token FAIL from omitted output in truncated bash output", async () => {
		const chunks: Buffer[] = [];
		// Generate 2500 lines:
		// Line 42: bare FAIL token
		// Lines 1-2000: omitted by lines truncation (2000 max lines)
		// Lines 501-2500: visible tail
		const lines: string[] = [];
		for (let i = 1; i <= 2500; i++) {
			if (i === 42) {
				lines.push("FAIL tests/auth/token.spec.ts (status: 401)");
			} else {
				lines.push(`step ${i}: process running normally`);
			}
		}
		chunks.push(Buffer.from(`${lines.join("\n")}\n`, "utf-8"));

		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				for (const chunk of chunks) {
					onData(chunk);
				}
				return { exitCode: 1 };
			},
		};

		const bash = createBashTool(process.cwd(), { operations });

		let caughtError: Error | undefined;
		try {
			await bash.execute("test-bare-fail", { command: "test" });
		} catch (err) {
			caughtError = err as Error;
		}

		expect(caughtError).toBeDefined();
		const message = caughtError!.message;
		// Must include omitted output failure evidence
		expect(message).toContain("[Omitted output contains failure evidence");
		expect(message).toContain("Line 42: FAIL tests/auth/token.spec.ts (status: 401)");
		// Must preserve normal truncation notice
		expect(message).toMatch(/\[Showing lines \d+-2500 of 2500.*\. Full output: /);
		// Must preserve normal exit code notice
		expect(message).toContain("Command exited with code 1");
	});

	it("surfaces ordinary error/failed patterns from omitted output", async () => {
		const lines: string[] = [];
		for (let i = 1; i <= 2500; i++) {
			if (i === 98) {
				lines.push("ERROR: Cannot find module 'left-pad'");
			} else {
				lines.push(`compiling package ${i}`);
			}
		}

		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				onData(Buffer.from(`${lines.join("\n")}\n`, "utf-8"));
				return { exitCode: 1 };
			},
		};

		const bash = createBashTool(process.cwd(), { operations });

		let caughtError: Error | undefined;
		try {
			await bash.execute("test-error-pattern", { command: "test" });
		} catch (err) {
			caughtError = err as Error;
		}

		expect(caughtError).toBeDefined();
		expect(caughtError!.message).toContain("ERROR: Cannot find module 'left-pad'");
		expect(caughtError!.message).toContain("[Omitted output contains failure evidence");
	});

	it("produces no false note for clean output even when truncated", async () => {
		const lines: string[] = [];
		for (let i = 1; i <= 3000; i++) {
			if (i === 100) {
				lines.push("Tests: 50 passed, 0 failed");
			} else {
				lines.push(`build progress item ${i}`);
			}
		}

		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				onData(Buffer.from(`${lines.join("\n")}\n`, "utf-8"));
				return { exitCode: 0 };
			},
		};

		const bash = createBashTool(process.cwd(), { operations });
		const result = await bash.execute("test-clean-output", { command: "test" });
		const text = getTextOutput(result);

		// Truncation notice must be present
		expect(text).toMatch(/\[Showing lines \d+-\d+ of 3000\. Full output: /);
		// But NO spill summary
		expect(text).not.toContain("[Omitted output contains failure evidence");
		expect(result.details?.spillSummary).toBeUndefined();
	});

	it("does not duplicate evidence when visible tail already contains the evidence", async () => {
		const lines: string[] = [];
		// Same error appears at line 50 (omitted) and line 2200 (visible tail)
		for (let i = 1; i <= 2500; i++) {
			if (i === 50 || i === 2200) {
				lines.push("FAIL tests/login.spec.ts: invalid credentials");
			} else {
				lines.push(`test case ${i} ok`);
			}
		}

		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				onData(Buffer.from(`${lines.join("\n")}\n`, "utf-8"));
				return { exitCode: 1 };
			},
		};

		const bash = createBashTool(process.cwd(), { operations });

		let caughtError: Error | undefined;
		try {
			await bash.execute("test-no-duplicate", { command: "test" });
		} catch (err) {
			caughtError = err as Error;
		}

		expect(caughtError).toBeDefined();
		const text = caughtError!.message;
		// The error is visible in the tail
		expect(text).toContain("FAIL tests/login.spec.ts: invalid credentials");
		// Since it's already visible in the tail, it should NOT be duplicated in an omitted notice
		expect(text).not.toContain("[Omitted output contains failure evidence");
	});

	it("produces bounded output when omitted region contains hundreds of failures", async () => {
		const lines: string[] = [];
		// 1500 failures in omitted region (lines 1-1500)
		for (let i = 1; i <= 2500; i++) {
			if (i <= 500) {
				lines.push(`FAIL tests/mod_${i}.spec.ts`);
			} else {
				lines.push(`PASS tests/mod_${i}.spec.ts`);
			}
		}

		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				onData(Buffer.from(`${lines.join("\n")}\n`, "utf-8"));
				return { exitCode: 1 };
			},
		};

		const bash = createBashTool(process.cwd(), { operations });

		let caughtError: Error | undefined;
		try {
			await bash.execute("test-bounded-output", { command: "test" });
		} catch (err) {
			caughtError = err as Error;
		}

		expect(caughtError).toBeDefined();
		const text = caughtError!.message;
		expect(text).toContain("[Omitted output contains failure evidence");
		// Count lines starting with "  Line "
		const summaryLines = text.split("\n").filter((l) => l.startsWith("  Line "));
		expect(summaryLines.length).toBeLessThanOrEqual(5);
		expect(text).toContain("more failure lines in omitted output; see full log");
	});

	it("preserves exit code 0 when command succeeds despite omitted non-fatal warning/evidence", async () => {
		const lines: string[] = [];
		for (let i = 1; i <= 2500; i++) {
			if (i === 10) {
				lines.push("ERROR: optional cache load failed, continuing");
			} else {
				lines.push(`item ${i}`);
			}
		}

		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				onData(Buffer.from(`${lines.join("\n")}\n`, "utf-8"));
				return { exitCode: 0 };
			},
		};

		const bash = createBashTool(process.cwd(), { operations });
		const result = await bash.execute("test-exit-0", { command: "test" });
		const text = getTextOutput(result);

		expect(text).toContain("ERROR: optional cache load failed, continuing");
		expect(text).toContain("[Omitted output contains failure evidence");
		expect(result.details?.truncation?.truncated).toBe(true);
	});
});

describe("SpillGuard Real Process End-to-End Tests", () => {
	it("surfaces omitted bare FAIL token from real subprocess output", async () => {
		const bash = createBashTool(process.cwd());
		// Run a node script that emits bare FAIL at line 42 and then 2500 normal lines, exiting 1
		const script = `
			console.log("start of test run");
			for (let i = 2; i <= 2500; i++) {
				if (i === 42) {
					console.log("FAIL tests/core/token.spec.ts (expected 200, got 401)");
				} else {
					console.log("step " + i + ": ok");
				}
			}
			process.exitCode = 1;
		`;
		let caughtError: Error | undefined;
		try {
			await bash.execute("real-bare-fail", {
				command: `node -e '${script.replace(/\n/g, " ")}'`,
			});
		} catch (err) {
			caughtError = err as Error;
		}

		expect(caughtError).toBeDefined();
		const message = caughtError!.message;
		expect(message).toContain("[Omitted output contains failure evidence");
		expect(message).toContain("Line 42: FAIL tests/core/token.spec.ts (expected 200, got 401)");
		expect(message).toMatch(/\[Showing lines \d+-2500 of 2500.*\. Full output: /);
		expect(message).toContain("Command exited with code 1");
	});

	it("surfaces omitted root cause from adversarial flood fixture", async () => {
		const bash = createBashTool(process.cwd());
		// Simulates the exact adversarial flood: root cause early, 900 downstream FAILs in visible tail
		const script = `
			for (let i = 1; i <= 2200; i++) {
				if (i === 98) {
					console.log("ERROR: Cannot find module \\"left-pad\\"");
				} else if (i >= 1300 && i <= 2196) {
					console.log("FAIL tests/login.spec.ts case" + i + " expected 200, got 500");
				} else {
					console.log("log line " + i);
				}
			}
			process.exitCode = 1;
		`;
		let caughtError: Error | undefined;
		try {
			await bash.execute("real-adversarial-flood", {
				command: `node -e '${script.replace(/\n/g, " ")}'`,
			});
		} catch (err) {
			caughtError = err as Error;
		}

		expect(caughtError).toBeDefined();
		const message = caughtError!.message;
		// The omitted root cause MUST be surfaced
		expect(message).toContain('ERROR: Cannot find module "left-pad"');
		// Normal truncation notice must be preserved
		expect(message).toMatch(/\[Showing lines \d+-2200 of 2200.*\. Full output: /);
		expect(message).toContain("Command exited with code 1");
	});

	it("leaves clean real subprocess output without false spill notes", async () => {
		const bash = createBashTool(process.cwd());
		const result = await bash.execute("real-clean-seq", { command: "seq 3000" });
		const text = getTextOutput(result);

		expect(text).toMatch(/\[Showing lines 1001-3000 of 3000\. Full output: /);
		expect(text).not.toContain("[Omitted output contains failure evidence");
		expect(result.details?.spillSummary).toBeUndefined();
	});

	it("does not duplicate when real subprocess output already shows the failure in the visible tail", async () => {
		const bash = createBashTool(process.cwd());
		const script = `
			for (let i = 1; i <= 2500; i++) {
				if (i === 50 || i === 2400) {
					console.log("FAIL tests/auth.spec.ts (invalid token)");
				} else {
					console.log("info line " + i);
				}
			}
			process.exitCode = 1;
		`;
		let caughtError: Error | undefined;
		try {
			await bash.execute("real-duplicate-check", {
				command: `node -e '${script.replace(/\n/g, " ")}'`,
			});
		} catch (err) {
			caughtError = err as Error;
		}

		expect(caughtError).toBeDefined();
		const message = caughtError!.message;
		// The error is in the visible tail
		expect(message).toContain("FAIL tests/auth.spec.ts (invalid token)");
		// No omitted output failure notice since it's already in the tail
		expect(message).not.toContain("[Omitted output contains failure evidence");
	});
});
