import { describe, expect, it } from "vitest";
import {
	buildContextEntries,
	buildSessionContext,
	type SessionEntry,
	type SessionHeader,
	SessionManager,
	type SessionMessageEntry,
} from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

function header(): SessionHeader {
	return {
		type: "session",
		version: 3,
		id: "session-cycle",
		timestamp: "2025-01-01T00:00:00Z",
		cwd: "/tmp/cycle",
	};
}

function user(id: string, parentId: string | null, text = id): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:00Z",
		message: { role: "user", content: text, timestamp: 1 },
	};
}

function load(entries: SessionEntry[]): SessionManager {
	return SessionManager.inMemory("/tmp/cycle", undefined, [header(), ...entries]);
}

function expectCycle(walk: () => unknown, id: string): void {
	expect(walk).toThrow(`Session parent cycle detected at entry ${id}`);
}

describe("session parent cycles", () => {
	describe("corrupted parent links", () => {
		it("throws on a self cycle without mutating the loaded session", () => {
			const entries = [user("self", "self")];
			expectCycle(() => buildContextEntries(entries), "self");
			expectCycle(() => buildSessionContext(entries), "self");

			const session = load(entries);
			const before = session.getEntries();
			expectCycle(() => session.getBranch(), "self");
			expectCycle(() => session.getBranch("self"), "self");
			expectCycle(() => session.buildSessionContext(), "self");
			expect(session.getLeafId()).toBe("self");
			expect(session.getEntries()).toEqual(before);
		});

		it("throws on a two-node cycle and names the repeated entry", () => {
			const entries = [user("left", "right"), user("right", "left")];
			expectCycle(() => buildContextEntries(entries), "right");
			expectCycle(() => buildContextEntries(entries, "left"), "left");

			const session = load(entries);
			expectCycle(() => session.getBranch(), "right");
			expectCycle(() => session.getBranch("left"), "left");
		});

		it("throws on a long cycle and names the repeated entry", () => {
			const entries = [
				user("n0", "n5"),
				user("n1", "n0"),
				user("n2", "n1"),
				user("n3", "n2"),
				user("n4", "n3"),
				user("n5", "n4"),
			];
			expectCycle(() => buildContextEntries(entries), "n5");
			expectCycle(() => buildSessionContext(entries, "n2"), "n2");

			const session = load(entries);
			expectCycle(() => session.getBranch(), "n5");
			expectCycle(() => session.getBranch("n0"), "n0");
			expect(session.getLeafId()).toBe("n5");
		});
	});

	describe("well-formed history", () => {
		it("walks metadata and an empty leaf without treating them as cycles", () => {
			expect(buildContextEntries([])).toEqual([]);
			expect(buildSessionContext([], null)).toEqual({ messages: [], thinkingLevel: "off", model: null });

			const session = SessionManager.inMemory();
			expect(session.getLeafId()).toBeNull();
			expect(session.getBranch()).toEqual([]);
			expect(session.buildSessionContext()).toEqual({ messages: [], thinkingLevel: "off", model: null });

			const rootId = session.appendMessage(userMsg("hello"));
			session.appendThinkingLevelChange("high");
			session.appendModelChange("openai", "gpt-4");
			session.appendCustomEntry("state", { ok: true });
			session.appendSessionInfo("named");
			session.appendUsage("cache_warm", "openai", "gpt-4", {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			});
			session.appendLabelChange(rootId, "mark");
			const omittedId = session.appendMessage(userMsg("hidden"));
			session.appendContextEdit(omittedId, null);
			session.appendMessage(assistantMsg("done"));

			expect(session.getBranch().map((entry) => entry.type)).toEqual([
				"message",
				"thinking_level_change",
				"model_change",
				"custom",
				"session_info",
				"usage",
				"label",
				"message",
				"context_edit",
				"message",
			]);
			const context = session.buildSessionContext();
			expect(context.thinkingLevel).toBe("high");
			expect(context.model).toEqual({ provider: "anthropic", modelId: "test" });
			expect(context.messages.map((message) => message.role)).toEqual(["user", "assistant"]);

			session.resetLeaf();
			expect(session.getBranch()).toEqual([]);
			expect(session.buildSessionContext().messages).toEqual([]);
		});

		it("walks one root of a multi-root session and ignores the other", () => {
			const session = SessionManager.inMemory();
			const rootA = session.appendMessage(userMsg("a"));
			const child = session.appendMessage(userMsg("a-child"));
			session.resetLeaf();
			const rootB = session.appendMessage(userMsg("b"));

			expect(session.getBranch().map((entry) => entry.id)).toEqual([rootB]);
			expect(session.getBranch(child).map((entry) => entry.id)).toEqual([rootA, child]);
			expect(session.getTree().map((node) => node.entry.id)).toEqual([rootA, rootB]);
			expect(buildContextEntries(session.getEntries(), child).map((entry) => entry.id)).toEqual([rootA, child]);
		});

		it("does not walk an unreachable cycle when the active leaf is well formed", () => {
			const entries = [user("c1", "c2"), user("c2", "c1"), user("root", null, "ok"), user("leaf", "root", "ok")];
			expect(buildContextEntries(entries).map((entry) => entry.id)).toEqual(["root", "leaf"]);
			expect(buildSessionContext(entries).messages).toHaveLength(2);
			expectCycle(() => buildContextEntries(entries, "c1"), "c1");

			const session = load(entries);
			const before = session.getEntries().map((entry) => entry.id);
			expect(session.getBranch().map((entry) => entry.id)).toEqual(["root", "leaf"]);
			expectCycle(() => session.getBranch("c2"), "c2");
			expect(session.getLeafId()).toBe("leaf");
			expect(session.getEntries().map((entry) => entry.id)).toEqual(before);
		});

		it("stops at a missing parent instead of treating it as a cycle", () => {
			expect(buildContextEntries([user("orphan", "missing")]).map((entry) => entry.id)).toEqual(["orphan"]);
			expect(
				load([user("orphan", "missing")])
					.getBranch()
					.map((entry) => entry.id),
			).toEqual(["orphan"]);
		});
	});
});
