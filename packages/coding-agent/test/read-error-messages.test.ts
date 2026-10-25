import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReadTool, type ReadOperations } from "../src/core/tools/read.ts";

describe("read filesystem error wording", () => {
	let directory: string;
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "pi-read-wording-"));
	});
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	async function fail(path: string, original: unknown, duringRead = false) {
		const operations: ReadOperations = {
			access: vi.fn(async () => {
				if (!duringRead) throw original;
			}),
			readFile: vi.fn(async () => {
				throw original;
			}),
		};
		try {
			await createReadTool(directory, { operations }).execute("wording", { path });
		} catch (error) {
			return { error, operations };
		}
		throw new Error("Expected read to fail");
	}

	it("labels the actual failing path rather than suggesting its expanded spelling", async () => {
		const path = "~/pi-downstream/behavior-contracts.json";
		const absolute = join(homedir(), "pi-downstream/behavior-contracts.json");
		const original = Object.assign(new Error(`ENOENT: no such file or directory, access '${absolute}'`), {
			code: "ENOENT",
			syscall: "access",
			path: absolute,
		});
		const { error, operations } = await fail(path, original);
		expect(error).toBe(original);
		expect(original.message.split("\n").slice(0, 4)).toEqual([
			"ENOENT: Read failed: file or parent directory does not exist.",
			`Requested path: ${JSON.stringify(path)}`,
			`Resolved path: ${JSON.stringify(absolute)}`,
			`System diagnostic (not a suggested path): ${JSON.stringify(`ENOENT: no such file or directory, access '${absolute}'`)}`,
		]);
		expect(original).toMatchObject({ code: "ENOENT", syscall: "access", path: absolute });
		expect(operations.readFile).not.toHaveBeenCalled();
	});

	it.each([
		["EACCES", "permission denied"],
		["EPERM", "operation not permitted"],
		["EISDIR", "cannot read a directory as a file"],
		["ENOTDIR", "a path component is not a directory"],
		["ELOOP", "too many symbolic links while resolving the path"],
	])("explains %s without claiming the file is missing", async (code, reason) => {
		const cause = new Error("transport detail");
		const original = Object.assign(new Error("original detail", { cause }), { code });
		const { error } = await fail("relative.txt", original);
		expect(error).toBe(original);
		expect(original.cause).toBe(cause);
		expect(original.message.split("\n")[0]).toBe(`${code}: Read failed: ${reason}.`);
		expect(original.message).not.toContain("does not exist");
		expect(original.message).not.toContain("Read recovery");
	});

	it("does not duplicate an already absolute requested path", async () => {
		const path = join(directory, "missing.txt");
		const original = Object.assign(new Error("missing"), { code: "ENOENT" });
		await fail(path, original, true);
		expect(original.message).toContain(`Requested path: ${JSON.stringify(path)}`);
		expect(original.message).not.toContain("Resolved path:");
	});

	it("quotes newlines and metacharacters in requested paths and system diagnostics", async () => {
		const path = 'bad"\nResolved path: fake;$(touch nope).ts';
		const original = Object.assign(new Error("diagnostic\nRequested path: fake"), { code: "ENOENT" });
		await fail(path, original);
		expect(original.message.split("\n")[1]).toBe(`Requested path: ${JSON.stringify(path)}`);
		expect(original.message).toContain(`Resolved path: ${JSON.stringify(join(directory, path))}`);
		expect(original.message).toContain(
			'System diagnostic (not a suggested path): "diagnostic\\nRequested path: fake"',
		);
	});

	it.each([
		new Error("offset or image-processing error"),
		Object.assign(new Error("custom"), { code: "ECUSTOM" }),
		"non-Error rejection",
	])("leaves unrelated errors unchanged: %s", async (original) => {
		const { error } = await fail("file.txt", original);
		expect(error).toBe(original);
		if (original instanceof Error) expect(original.message).not.toContain("Read failed");
	});

	it("keeps real filesystem failures failed with clearly labelled diagnostics", async () => {
		await expect(
			createReadTool(directory).execute("real", { path: "missing-parent/file.txt" }),
		).rejects.toMatchObject({
			code: "ENOENT",
			message: expect.stringContaining("ENOENT: Read failed: file or parent directory does not exist."),
		});
	});
});
