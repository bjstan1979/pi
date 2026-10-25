import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReadTool, type ReadOperations } from "../src/core/tools/read.ts";

function missingError(code = "ENOENT") {
	return Object.assign(new Error(`${code}: original read failure`), { code });
}

function remoteOperations(error: Error): ReadOperations {
	return {
		access: vi.fn(async () => {
			throw error;
		}),
		readFile: vi.fn(async () => Buffer.from("must not read candidates")),
	};
}

async function readError(cwd: string, path: string, operations?: ReadOperations): Promise<NodeJS.ErrnoException> {
	try {
		await createReadTool(cwd, { operations }).execute("test", { path });
	} catch (error) {
		if (error instanceof Error) return error;
		throw error;
	}
	throw new Error("Expected read to fail");
}

describe("read ENOENT recovery hints", () => {
	let directory: string;
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "pi-read-enoent-"));
	});
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	it("suggests actual same-stem files, including case variants, without reading them", async () => {
		await Promise.all([
			writeFile(join(directory, "_all.tsx"), "private candidate contents"),
			writeFile(join(directory, "_ALL.js"), "another candidate"),
			writeFile(join(directory, "unrelated.ts"), "unrelated"),
			mkdir(join(directory, "_all.jsx")),
		]);
		const error = await readError(directory, "_all.ts");
		expect(error.code).toBe("ENOENT");
		expect(error.message).toMatch(/^ENOENT:/);
		expect(error.message).toContain(JSON.stringify(join(directory, "_all.tsx")));
		expect(error.message).toContain(JSON.stringify(join(directory, "_ALL.js")));
		expect(error.message).not.toContain("unrelated.ts");
		expect(error.message).not.toContain("_all.jsx");
		expect(error.message).not.toContain("private candidate contents");
		expect(error.message).toContain("not read");
	});

	it.each(["missing.ts", "missing-parent/missing.ts"])("provides recovery guidance for %s", async (path) => {
		const error = await readError(directory, path);
		expect(error.code).toBe("ENOENT");
		expect(error.message).toContain("No same-stem candidates");
		expect(error.message).toContain("Use ls or find");
	});

	it("JSON-quotes paths and names containing shell metacharacters and newlines", async () => {
		const stem = 'weird";$(touch nope)\n';
		await writeFile(join(directory, `${stem}.tsx`), "candidate");
		const error = await readError(directory, `${stem}.ts`);
		expect(error.message).toContain(JSON.stringify(join(directory, `${stem}.tsx`)));
		expect(error.message).toContain(`Read recovery for ${JSON.stringify(join(directory, `${stem}.ts`))}`);
		expect(error.message).not.toContain("Use bash:");
	});

	it("does not change successful reads", async () => {
		await writeFile(join(directory, "present.ts"), "expected contents");
		const result = await createReadTool(directory).execute("test", { path: "present.ts" });
		expect(result.content).toEqual([{ type: "text", text: "expected contents" }]);
	});

	it("never falls back to local candidate lookup for custom operations", async () => {
		await writeFile(join(directory, "remote.tsx"), "local-only secret");
		const original = missingError();
		const operations = remoteOperations(original);
		const error = await readError(directory, "remote.ts", operations);
		expect(error).toBe(original);
		expect(error.message).toContain("Use ls or find");
		expect(error.message).not.toContain("remote.tsx");
		expect(operations.readFile).not.toHaveBeenCalled();
	});

	it("uses injected remote candidates and preserves error identity, code, and the labelled diagnostic", async () => {
		const original = missingError();
		const operations = remoteOperations(original);
		const listDirectory = vi.fn(async function* (path: string, signal?: AbortSignal) {
			expect(path).toBe(directory);
			expect(signal).toBeUndefined();
			yield { name: "remote.tsx", isDirectory: false };
			yield { name: "REMOTE.js", isDirectory: false };
			yield { name: "../remote.jsx", isDirectory: false };
			yield { name: "remote.json", isDirectory: true };
		});
		operations.listDirectory = listDirectory;
		const error = await readError(directory, "remote.ts", operations);
		expect(error).toBe(original);
		expect(error.code).toBe("ENOENT");
		expect(error.message.startsWith("ENOENT: Read failed: file or parent directory does not exist.\n")).toBe(true);
		expect(error.message).toContain('System diagnostic (not a suggested path): "ENOENT: original read failure"');
		expect(error.message).toContain(JSON.stringify(join(directory, "remote.tsx")));
		expect(error.message).toContain(JSON.stringify(join(directory, "REMOTE.js")));
		expect(error.message).not.toContain("remote.jsx");
		expect(error.message).not.toContain("remote.json");
		expect(listDirectory).toHaveBeenCalledOnce();
		expect(operations.readFile).not.toHaveBeenCalled();
		expect(operations.access).toHaveBeenCalledOnce();
	});

	it.each(["EACCES", "EPERM", "EISDIR"])("does not search for candidates on %s", async (code) => {
		const original = missingError(code);
		const operations = remoteOperations(original);
		operations.listDirectory = vi.fn(async function* () {
			yield { name: "missing.tsx", isDirectory: false };
		});
		const error = await readError(directory, "missing.ts", operations);
		expect(error).toBe(original);
		expect(error.message).toContain(`System diagnostic (not a suggested path): "${code}: original read failure"`);
		expect(error.message).not.toContain("Read recovery");
		expect(operations.listDirectory).not.toHaveBeenCalled();
	});

	it("preserves ENOENT when candidate enumeration fails", async () => {
		const original = missingError();
		const operations = remoteOperations(original);
		operations.listDirectory = () => ({
			[Symbol.asyncIterator]() {
				return {
					async next(): Promise<IteratorResult<{ name: string; isDirectory: boolean }>> {
						throw missingError("EACCES");
					},
				};
			},
		});
		expect(await readError(directory, "remote.ts", operations)).toBe(original);
		expect(original.message).toContain("ENOENT: original read failure");
		expect(original.message).toContain("Use ls or find");
		expect(original.message).not.toContain("EACCES");
	});

	it("leaves frozen errors unchanged", async () => {
		const original = Object.freeze(missingError());
		expect(await readError(directory, "remote.ts", remoteOperations(original))).toBe(original);
		expect(original.message).toBe("ENOENT: original read failure");
	});

	it("caps actual local candidate hints at five", async () => {
		await Promise.all(
			Array.from({ length: 8 }, (_, index) => writeFile(join(directory, `local.ext${index}`), "candidate")),
		);
		const error = await readError(directory, "local.ts");
		expect(error.code).toBe("ENOENT");
		expect(error.message.match(/local\.ext\d/g)).toHaveLength(5);
	});

	it("matches names differing only in case and files with no extension", async () => {
		await Promise.all([
			writeFile(join(directory, "REMOTE.TS"), "case variant"),
			writeFile(join(directory, "remote"), "extensionless candidate"),
		]);
		const error = await readError(directory, "remote.ts");
		expect(error.message).toContain(JSON.stringify(join(directory, "REMOTE.TS")));
		expect(error.message).toContain(JSON.stringify(join(directory, "remote")));
	});

	it("caps candidates at five and closes the iterator", async () => {
		const operations = remoteOperations(missingError());
		let scanned = 0;
		let closed = false;
		operations.listDirectory = async function* () {
			try {
				for (let index = 0; index < 20; index++) {
					scanned++;
					yield { name: `remote.ext${index}`, isDirectory: false };
				}
			} finally {
				closed = true;
			}
		};
		const error = await readError(directory, "remote.ts", operations);
		expect(scanned).toBe(5);
		expect(closed).toBe(true);
		expect(error.message.match(/remote\.ext\d/g)).toHaveLength(5);
		expect(error.message).not.toContain("remote.ext5");
	});

	it("caps all directory entries, including directories, at 1000", async () => {
		const operations = remoteOperations(missingError());
		let scanned = 0;
		let closed = false;
		operations.listDirectory = async function* () {
			try {
				while (true) {
					scanned++;
					yield { name: "unrelated", isDirectory: true };
				}
			} finally {
				closed = true;
			}
		};
		const error = await readError(directory, "remote.ts", operations);
		expect(scanned).toBe(1000);
		expect(closed).toBe(true);
		expect(error.message).toContain("Use ls or find");
	});

	it("also enriches ENOENT from readFile after successful access", async () => {
		const original = missingError();
		const operations: ReadOperations = {
			access: async () => {},
			readFile: async () => {
				throw original;
			},
			async *listDirectory() {
				yield { name: "remote.tsx", isDirectory: false };
			},
		};
		expect(await readError(directory, "remote.ts", operations)).toBe(original);
		expect(original.message).toContain("remote.tsx");
	});

	it("retains immediate cancellation while enrichment is waiting", async () => {
		const original = missingError();
		const controller = new AbortController();
		const operations = remoteOperations(original);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started!: () => void;
		const entered = new Promise<void>((resolve) => {
			started = resolve;
		});
		let closed!: () => void;
		const finished = new Promise<void>((resolve) => {
			closed = resolve;
		});
		operations.listDirectory = async function* (_path, signal) {
			expect(signal).toBe(controller.signal);
			try {
				started();
				await gate;
				yield { name: "remote.tsx", isDirectory: false };
			} finally {
				closed();
			}
		};
		const result = createReadTool(directory, { operations }).execute(
			"test",
			{ path: "remote.ts" },
			controller.signal,
		);
		const rejected = expect(result).rejects.toThrow("Operation aborted");
		await entered;
		controller.abort();
		await rejected;
		release();
		await finished;
		expect(original.message).toBe("ENOENT: original read failure");
		expect(operations.readFile).not.toHaveBeenCalled();
	});

	it("does no I/O when already cancelled", async () => {
		const controller = new AbortController();
		controller.abort();
		const operations = remoteOperations(missingError());
		await expect(
			createReadTool(directory, { operations }).execute("test", { path: "remote.ts" }, controller.signal),
		).rejects.toThrow("Operation aborted");
		expect(operations.access).not.toHaveBeenCalled();
		expect(operations.readFile).not.toHaveBeenCalled();
	});
});
