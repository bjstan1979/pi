import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import type { CompactionEntry } from "../../src/core/session-manager.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const tempDirs: string[] = [];

function persistedSession(): SessionManager {
	const tempDir = mkdtempSync(join(tmpdir(), "compaction-boundary-"));
	tempDirs.push(tempDir);
	return SessionManager.create(tempDir, tempDir);
}

afterEach(() => {
	for (const tempDir of tempDirs.splice(0)) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

function textOf(message: AgentMessage): string {
	if ("summary" in message && typeof message.summary === "string") return message.summary;
	if ("content" in message && typeof message.content === "string") return message.content;
	return "";
}

describe("appendCompaction boundary", () => {
	it("keeps null as a retain-none boundary and does not require that id to already exist", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("discarded"));
		const leafBefore = session.getLeafId();
		const compactionId = session.appendCompaction("exact handoff", null, 100);

		expect(session.getEntry(compactionId)).toMatchObject({
			type: "compaction",
			parentId: leafBefore,
			firstKeptEntryId: compactionId,
		});
		session.appendMessage(userMsg("after"));
		expect(session.buildSessionContext().messages.map(textOf)).toEqual(["exact handoff", "after"]);
	});

	it("accepts context-invisible, omitted, and existing history boundaries on the active branch", () => {
		const session = SessionManager.inMemory();
		const ancientId = session.appendMessage(userMsg("ancient"));
		const labelId = session.appendLabelChange(ancientId, "checkpoint");
		const customId = session.appendCustomEntry("state", { ok: true });
		const thinkingId = session.appendThinkingLevelChange("high");
		const modelId = session.appendModelChange("openai", "gpt-4");
		const infoId = session.appendSessionInfo("named");
		const usageId = session.appendUsage("cache_warm", "openai", "gpt-4", usage, "warm").id;
		const omittedId = session.appendMessage(userMsg("omitted"));
		const editId = session.appendContextEdit(omittedId, null);
		const keptId = session.appendMessage(userMsg("kept"));

		const boundaries = [
			ancientId,
			labelId,
			customId,
			thinkingId,
			modelId,
			infoId,
			usageId,
			omittedId,
			editId,
			keptId,
		];
		let previousCompactionId = "";
		for (const boundary of boundaries) {
			previousCompactionId = session.appendCompaction(`summary ${boundary}`, boundary, 10);
			expect(session.getEntry(previousCompactionId)).toMatchObject({
				type: "compaction",
				firstKeptEntryId: boundary,
			});
		}
		// A prior compaction entry is itself a legal raw-history boundary.
		const fromCompactionId = session.appendCompaction("from prior compaction", previousCompactionId, 10);
		expect(session.getEntry(fromCompactionId)).toMatchObject({ firstKeptEntryId: previousCompactionId });

		session.appendMessage(userMsg("tail"));
		const context = session.buildSessionContext();
		expect(context.messages.at(-1)).toMatchObject({ role: "user", content: "tail" });
		expect(context.thinkingLevel).toBe("high");
		expect(context.messages.some((message) => textOf(message) === "omitted")).toBe(false);
	});

	it("rejects unknown, empty, and foreign boundaries without writing or moving the leaf", () => {
		const empty = persistedSession();
		expect(() => empty.appendCompaction("summary", "missing", 1)).toThrow('Compaction boundary "missing" not found');
		expect(empty.getLeafId()).toBeNull();
		expect(empty.getEntryCount()).toBe(0);
		expect(empty.getSessionFile()).toBeDefined();
		expect(existsSync(empty.getSessionFile()!)).toBe(false);

		const session = persistedSession();
		const rootId = session.appendMessage(userMsg("root"));
		const abandonedId = session.appendMessage(userMsg("abandoned"));
		session.branch(rootId);
		const activeId = session.appendMessage(assistantMsg("active"));
		const file = session.getSessionFile();
		expect(file).toBeDefined();
		const before = readFileSync(file!, "utf8");
		const leafId = session.getLeafId();
		const entryCount = session.getEntryCount();
		const messages = session.buildSessionContext().messages;

		expect(() => session.appendCompaction("summary", "missing", 1)).toThrow(
			'Compaction boundary "missing" not found',
		);
		expect(() => session.appendCompaction("summary", "", 1)).toThrow('Compaction boundary "" not found');
		expect(() => session.appendCompaction("summary", abandonedId, 1)).toThrow(
			`Compaction boundary "${abandonedId}" is not on the active branch`,
		);

		expect(session.getLeafId()).toBe(leafId);
		expect(session.getEntryCount()).toBe(entryCount);
		expect(session.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
		expect(readFileSync(file!, "utf8")).toBe(before);
		expect(session.buildSessionContext().messages).toEqual(messages);

		const compactionId = session.appendCompaction("kept summary", activeId, 10);
		const compaction = session.getEntry(compactionId) as CompactionEntry;
		expect(compaction.firstKeptEntryId).toBe(activeId);
		expect(session.getLeafId()).toBe(compactionId);
		expect(readFileSync(file!, "utf8")).not.toBe(before);
	});
});
