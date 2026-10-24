import { randomUUID } from "node:crypto";
import { lstatSync, openSync, writeSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

// Explicit local opt-in. Never log argv, cwd, environment, output, or error text.
// One private file per process, capped at 1 MiB; no rotation or unbounded queue.
const MAX_LOG_BYTES = 1024 * 1024;
let sink: { directory: string; fd: number; bytes: number } | undefined;

interface ExecDiagnosticState {
	stdoutBytes: number;
	stderrBytes: number;
	outputExceeded: boolean;
	killReason?: "abort" | "timeout" | "output-limit";
	code?: number;
	killed?: boolean;
}

export function createExecDiagnostic(
	command: string,
): ((event: "start" | "overflow" | "finish", state: ExecDiagnosticState) => void) | undefined {
	const directory = process.env.PI_EXEC_DIAGNOSTICS_DIR;
	if (!directory) return undefined;
	try {
		if (!isAbsolute(directory)) return undefined;
		const stat = lstatSync(directory);
		if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) return undefined;
		if (process.getuid && stat.uid !== process.getuid()) return undefined;
		// Keep the first sink for this process; do not close a descriptor while
		// concurrent commands may still be writing their final records.
		if (sink && sink.directory !== directory) return undefined;
		if (!sink) {
			const fd = openSync(join(directory, `pi-exec-${process.pid}-${randomUUID()}.jsonl`), "ax", 0o600);
			sink = { directory, fd, bytes: 0 };
		}
		const target = sink;
		const id = randomUUID();
		const started = Date.now();
		const executable = basename(command)
			.replace(/[^a-zA-Z0-9._-]/g, "_")
			.slice(0, 64);
		// Keep only bounded source-file basenames and coordinates, never raw stack
		// lines (which can contain eval source, arguments, or absolute home paths).
		const caller = (new Error().stack ?? "")
			.split("\n")
			.slice(1, 12)
			.flatMap((line) => {
				const match = /([^/\\\s():]+):(\d+):(\d+)\)?$/.exec(line);
				return match ? [`${match[1].replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80)}:${match[2]}:${match[3]}`] : [];
			})
			.slice(0, 6);
		return (event, state) => {
			try {
				const record = `${JSON.stringify({
					schema: 1,
					id,
					time: new Date().toISOString(),
					event,
					executable,
					caller,
					elapsedMs: Date.now() - started,
					...state,
				})}\n`;
				const bytes = Buffer.byteLength(record);
				if (target.bytes + bytes > MAX_LOG_BYTES) return;
				// Charge the attempt before writing, even if the filesystem fails.
				target.bytes += bytes;
				writeSync(target.fd, record);
			} catch {
				// Diagnostics must never change command execution or crash Pi.
			}
		};
	} catch {
		return undefined;
	}
}
