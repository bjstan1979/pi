/**
 * Shared command execution utilities for extensions and custom tools.
 */

import { spawn } from "node:child_process";
import { waitForChildProcess } from "../utils/child-process.ts";
import { createExecDiagnostic } from "./exec-diagnostics.ts";

// Bound the raw combined output before decoding it. Output-producing commands
// must not grow a string until V8 throws from a Socket data handler.
const MAX_EXEC_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * Options for executing shell commands.
 */
export interface ExecOptions {
	/** AbortSignal to cancel the command */
	signal?: AbortSignal;
	/** Timeout in milliseconds */
	timeout?: number;
	/** Working directory */
	cwd?: string;
}

/**
 * Result of executing a shell command.
 */
export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
	killed: boolean;
}

/**
 * Execute a shell command and return stdout/stderr/code.
 * Supports timeout and abort signal. Combined stdout/stderr is limited to
 * 16 MiB; exceeding it terminates the command and returns a nonzero code with
 * an explicit diagnostic. Partial output must not be treated as success.
 */
export async function execCommand(
	command: string,
	args: string[],
	cwd: string,
	options?: ExecOptions,
): Promise<ExecResult> {
	const diagnostic = createExecDiagnostic(command);
	let stdoutBytes = 0;
	let stderrBytes = 0;
	let outputExceeded = false;
	let killReason: "abort" | "timeout" | "output-limit" | undefined;
	const diagnosticState = () => ({ stdoutBytes, stderrBytes, outputExceeded, killReason });
	diagnostic?.("start", diagnosticState());
	if (options?.signal?.aborted) {
		killReason = "abort";
		diagnostic?.("finish", { ...diagnosticState(), code: 1, killed: true });
		return { stdout: "", stderr: "Command aborted before execution", code: 1, killed: true };
	}
	return new Promise((resolve) => {
		const proc = spawn(command, args, {
			cwd,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let outputBytes = 0;
		let killed = false;
		let timeoutId: NodeJS.Timeout | undefined;
		let forceKillId: NodeJS.Timeout | undefined;

		const killProcess = () => {
			if (!killed) {
				killed = true;
				proc.kill("SIGTERM");
				// Force kill after 5 seconds if SIGTERM doesn't work
				forceKillId = setTimeout(() => {
					// proc.killed only means a signal was sent, not that it exited.
					if (proc.exitCode === null && proc.signalCode === null) {
						proc.kill("SIGKILL");
					}
				}, 5000);
			}
		};

		const abortProcess = () => {
			killReason ??= "abort";
			killProcess();
		};

		// Handle abort signal
		if (options?.signal) {
			if (options.signal.aborted) {
				abortProcess();
			} else {
				options.signal.addEventListener("abort", abortProcess, { once: true });
			}
		}

		// Handle timeout
		if (options?.timeout && options.timeout > 0) {
			timeoutId = setTimeout(() => {
				killReason ??= "timeout";
				killProcess();
			}, options.timeout);
		}

		const capture = (chunks: Buffer[], data: Buffer, stream: "stdout" | "stderr") => {
			if (outputExceeded) return;
			if (stream === "stdout") stdoutBytes += data.length;
			else stderrBytes += data.length;
			const remaining = MAX_EXEC_OUTPUT_BYTES - outputBytes;
			const retained = Math.min(remaining, data.length);
			if (retained > 0) {
				chunks.push(Buffer.from(data.subarray(0, retained)));
				outputBytes += retained;
				// Also bound collector overhead for very small writes.
				if (chunks.length >= 1024) chunks.splice(0, chunks.length, Buffer.concat(chunks));
			}
			if (data.length > remaining) {
				outputExceeded = true;
				killReason ??= "output-limit";
				diagnostic?.("overflow", diagnosticState());
				killProcess();
				// Stop draining inherited pipes if the direct child has already
				// exited but a descendant continues producing output.
				proc.stdout?.destroy();
				proc.stderr?.destroy();
			}
		};
		proc.stdout?.on("data", (data: Buffer) => capture(stdoutChunks, data, "stdout"));
		proc.stderr?.on("data", (data: Buffer) => capture(stderrChunks, data, "stderr"));

		const finish = (code: number | null) => {
			if (timeoutId) clearTimeout(timeoutId);
			if (forceKillId) clearTimeout(forceKillId);
			options?.signal?.removeEventListener("abort", abortProcess);
			const stdout = Buffer.concat(stdoutChunks).toString("utf8");
			let stderr = Buffer.concat(stderrChunks).toString("utf8");
			if (outputExceeded) {
				stderr += `\n[pi.exec] Command output exceeded ${MAX_EXEC_OUTPUT_BYTES} bytes; command terminated and output is incomplete.`;
			}
			const resultCode = outputExceeded ? 1 : (code ?? (killed ? 1 : 0));
			diagnostic?.("finish", { ...diagnosticState(), code: resultCode, killed });
			resolve({ stdout, stderr, code: resultCode, killed });
		};

		// Wait for process termination without hanging on inherited stdio handles
		// held open by detached descendants.
		waitForChildProcess(proc)
			.then(finish)
			.catch(() => finish(1));
	});
}
