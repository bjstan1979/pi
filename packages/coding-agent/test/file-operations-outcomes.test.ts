import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { prepareBranchEntries } from "../src/core/compaction/branch-summarization.ts";
import { prepareCompaction } from "../src/core/compaction/compaction.ts";
import {
	collectFileOperations,
	createFileOps,
	formatFileOperationDetails,
	getFileOperationDetails,
	inheritFileOperationDetails,
	serializeConversation,
	stripFileOperationTags,
} from "../src/core/compaction/utils.ts";
import { convertToLlm } from "../src/core/messages.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { createWriteTool } from "../src/core/tools/write.ts";

function call(id: string, name: string, path: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: { path } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "toolUse",
		timestamp: 0,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}
function result(id: string, name: string, isError = false, text = "content"): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		isError,
		content: [{ type: "text", text }],
		timestamp: 0,
	};
}
function entries(messages: AgentMessage[]): SessionEntry[] {
	return messages.map((message, i) => ({
		type: "message",
		id: `e${i}`,
		parentId: i ? `e${i - 1}` : null,
		timestamp: new Date(0).toISOString(),
		message,
	}));
}

const detailsFor = (messages: AgentMessage[]) => getFileOperationDetails(collectFileOperations(messages));

describe("outcome-correlated file operations", () => {
	it("requires successful matching results; serial and parallel failures never become reads", () => {
		const messages = [
			call("a", "read", "missing.ts"),
			call("b", "read", "actual.tsx"),
			result("b", "read"),
			result("a", "read", true, "ENOENT"),
			call("c", "read", "never-called.ts"),
		];
		const details = detailsFor(messages);
		expect(details.readFiles).toEqual(["actual.tsx"]);
		expect(details.failedReadFiles).toEqual(["missing.ts"]);
		expect(details.unconfirmedReadFiles).toEqual(["never-called.ts"]);
		expect(detailsFor([...messages].reverse())).toEqual(details);
	});

	it("does not infer success from existence, successful unrelated calls, or tool-name mismatches", () => {
		const details = detailsFor([call("x", "read", "exists.ts"), result("other", "read"), result("x", "ls")]);
		expect(details.readFiles).toEqual([]);
		expect(details.unconfirmedReadFiles).toEqual(["exists.ts"]);
	});

	it("does not treat a malformed result without explicit isError=false as success", () => {
		const malformed = result("x", "read");
		Reflect.deleteProperty(malformed, "isError");
		const details = detailsFor([call("x", "read", "not-proven"), malformed]);
		expect(details.readFiles).toEqual([]);
		expect(details.unconfirmedReadFiles).toEqual(["not-proven"]);
	});

	it("rejects ambiguous duplicate call IDs and duplicate results", () => {
		for (const messages of [
			[call("x", "read", "a"), call("x", "read", "b"), result("x", "read")],
			[call("x", "read", "a"), result("x", "read"), result("x", "read")],
		])
			expect(detailsFor(messages).readFiles).toEqual([]);
	});

	it("preserves historical success after a later failure, without claiming current existence", () => {
		const details = detailsFor([
			call("a", "read", "gone.ts"),
			result("a", "read"),
			call("b", "read", "gone.ts"),
			result("b", "read", true, "ENOENT"),
		]);
		expect(details.readFiles).toEqual(["gone.ts"]);
		expect(details.failedReadFiles).toEqual(["gone.ts"]);
		expect(formatFileOperationDetails(details)).toContain("not proof of full reading or current existence");
	});

	it("counts partial returned reads and read_skill only when successful", () => {
		const partial = call("a", "read", "part.ts");
		partial.content = [
			{ type: "toolCall", id: "a", name: "read", arguments: { path: "part.ts", offset: 2, limit: 1 } },
		];
		expect(
			detailsFor([partial, result("a", "read"), call("s", "read_skill", "SKILL.md"), result("s", "read_skill")])
				.readFiles,
		).toEqual(["SKILL.md", "part.ts"]);
	});

	it("uses nested status even when the parent tool fails or the nested report is incomplete", () => {
		const parent = result("parent", "codemode", true);
		parent.nestedCalls = {
			complete: false,
			calls: [
				{ id: "1", name: "read", arguments: { path: "ok" }, status: "ok" },
				{ id: "2", name: "read", arguments: { path: "failed" }, status: "error" },
				{ id: "3", name: "read", arguments: { path: "unfinished" }, status: "unfinished" },
				{ id: "4", name: "read", argumentsBytes: 50000, status: "ok" },
				{ id: "5", name: "write", arguments: { path: "mutated" }, status: "error" },
			],
		};
		const details = detailsFor([parent]);
		expect(details.readFiles).toEqual(["ok"]);
		expect(details.failedReadFiles).toEqual(["failed"]);
		expect(details.unconfirmedReadFiles).toEqual(["unfinished"]);
		expect(details.modifiedFiles).toEqual([]);
		expect(details.possiblyModifiedFiles).toEqual(["mutated"]);
	});

	it("keeps failed and interrupted writes/edits as possible mutations, not confirmed writes", () => {
		const details = detailsFor([
			call("a", "write", "a"),
			result("a", "write", true),
			call("b", "edit", "b"),
			call("c", "write", "c"),
			result("c", "write"),
			call("d", "edit", "d"),
			result("d", "edit"),
		]);
		expect(details.modifiedFiles).toEqual(["c", "d"]);
		expect(details.possiblyModifiedFiles).toEqual(["a", "b"]);
	});

	it("retains uncertainty when an actual write mutates disk before observing abort", async () => {
		const directory = await mkdtemp(join(tmpdir(), "pi-write-outcome-"));
		try {
			const controller = new AbortController();
			const tool = createWriteTool(directory, {
				operations: {
					mkdir: async (path) => {
						await mkdir(path, { recursive: true });
					},
					writeFile: async (path, content) => {
						await writeFile(path, content);
						controller.abort();
					},
				},
			});
			await expect(
				tool.execute("mutated", { path: "partial", content: "persisted" }, controller.signal),
			).rejects.toThrow("Operation aborted");
			expect(await readFile(join(directory, "partial"), "utf8")).toBe("persisted");
			const details = detailsFor([
				call("mutated", "write", "partial"),
				result("mutated", "write", true, "Operation aborted"),
			]);
			expect(details.modifiedFiles).toEqual([]);
			expect(details.possiblyModifiedFiles).toEqual(["partial"]);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("demotes legacy metadata and remains stable over two further compactions", () => {
		let ops = createFileOps();
		inheritFileOperationDetails({ readFiles: ["false-read.ts"], modifiedFiles: ["legacy-write"] }, ops);
		collectFileOperations([call("a", "read", "real.tsx"), result("a", "read")], ops);
		for (let generation = 0; generation < 2; generation++) {
			const details = getFileOperationDetails(ops);
			expect(details.readFiles).toEqual(["real.tsx"]);
			expect(details.unverifiedReadFiles).toEqual(["false-read.ts"]);
			expect(details.possiblyModifiedFiles).toEqual(["legacy-write"]);
			ops = createFileOps();
			inheritFileOperationDetails(details, ops);
		}
	});

	it("bounds error carryover and ignores malformed legacy values", () => {
		const ops = createFileOps();
		inheritFileOperationDetails({ readFiles: [null, 42, "old"], modifiedFiles: "bad" }, ops);
		collectFileOperations(
			Array.from({ length: 40 }, (_, i) => [call(`${i}`, "read", `${i}.ts`), result(`${i}`, "read", true)]).flat(),
			ops,
		);
		const details = getFileOperationDetails(ops);
		expect(details.failedReadFiles).toHaveLength(20);
		expect(details.unverifiedReadFiles).toEqual(["old"]);
	});

	it("strips inherited machine tags but preserves fenced examples", () => {
		const text =
			"Old summary\n<read-files>\nfalse.ts\n</read-files>\n```xml\n<read-files>\nexample\n</read-files>\n```";
		const stripped = stripFileOperationTags(text);
		expect(stripped).not.toContain("false.ts");
		expect(stripped).toContain("```xml\n<read-files>\nexample\n</read-files>\n```");
	});

	it("retains bounded branch error evidence and computes ops before token truncation", () => {
		const messages = [
			call("a", "read", "missing.ts"),
			result("a", "read", true, `ENOENT ${"x".repeat(20000)}`),
			call("b", "read", "valid.tsx"),
			result("b", "read"),
		];
		const prepared = prepareBranchEntries(entries(messages), 10000);
		expect(getFileOperationDetails(prepared.fileOps).readFiles).toEqual(["valid.tsx"]);
		const serialized = serializeConversation(convertToLlm(prepared.messages));
		expect(serialized).toContain('id="a" tool="read" isError=true');
		expect(serialized).toContain("ENOENT");
		expect(serialized.length).toBeLessThan(2000);
		expect(getFileOperationDetails(prepareBranchEntries(entries(messages), 0).fileOps).readFiles).toEqual([
			"valid.tsx",
		]);
	});

	it("correlates a call before a split-turn cut with its outcome in the turn prefix", () => {
		const messages: AgentMessage[] = [
			{ role: "user", content: "Read", timestamp: 0 },
			call("a", "read", "split.ts"),
			result("a", "read"),
			{
				...call("text", "none", "unused"),
				content: [{ type: "text", text: "tail ".repeat(1000) }],
				stopReason: "stop",
			},
		];
		const prepared = prepareCompaction(entries(messages), {
			enabled: true,
			reserveTokens: 200,
			keepRecentTokens: 10,
		});
		expect(prepared).toBeDefined();
		expect(getFileOperationDetails(prepared!.fileOps).readFiles).toEqual(["split.ts"]);
	});
});
