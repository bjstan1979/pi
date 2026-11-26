import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

function seed(harness: Harness): void {
	harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	const now = Date.now();
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "message to compact" }],
		timestamp: now - 1000,
	});
	const assistant = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "assistant response to compact" }],
		api: harness.session.model?.api ?? "anthropic-messages",
		provider: harness.session.model?.provider ?? "anthropic",
		model: harness.session.model?.id ?? "test",
		stopReason: "stop" as const,
		timestamp: now - 500,
		usage: {
			input: 100,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	harness.sessionManager.appendMessage(assistant);
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
}

describe("auto compaction listener errors", () => {
	it("does not turn a successful auto-compaction into a failure when a subscriber throws", async () => {
		const failed: string[] = [];
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "committed summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
					pi.on("session_compact_failed", () => {
						failed.push("failed");
					});
				},
			],
		});
		harnesses.push(harness);
		seed(harness);
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.result) throw new Error("listener boom");
		});

		const run = (
			harness.session as unknown as {
				_runAutoCompaction: (reason: "overflow", willRetry: boolean) => Promise<boolean>;
			}
		)._runAutoCompaction.bind(harness.session);

		await expect(run("overflow", true)).rejects.toThrow("listener boom");
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expect(failed).toEqual([]);
		expect(harness.eventsOfType("compaction_end").filter((event) => event.errorMessage)).toEqual([]);
	});
});
