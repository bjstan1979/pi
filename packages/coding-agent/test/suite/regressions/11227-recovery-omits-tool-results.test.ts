import { type AssistantMessage, fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

// https://github.com/earendil-works/pi/issues/11227
describe("issue #11227 recovery omits tool results with their tool call", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("pre-prompt recovery of a resumed length stop omits the truncated call and its result", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 1_000 }],
			settings: { compaction: { enabled: true } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);

		const now = Date.now();
		const model = harness.getModel();
		harness.sessionManager.appendMessage({ role: "user", content: "check status", timestamp: now - 1000 });
		const truncated: AssistantMessage = {
			...fauxAssistantMessage([fauxToolCall("bash", { command: "echo" }, { id: "call_truncated" })], {
				stopReason: "length",
				timestamp: now - 500,
			}),
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 100,
				output: 16,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 116,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		harness.sessionManager.appendMessage(truncated);
		harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call_truncated",
			toolName: "bash",
			isError: true,
			content: [{ type: "text", text: "Not executed: output token limit reached." }],
			timestamp: now - 400,
		});
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;

		let requestMessages: Message[] = [];
		harness.setResponses([
			(context) => {
				requestMessages = context.messages;
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("continue");

		const requestRoles = requestMessages.map((message) => message.role);
		expect(requestRoles).not.toContain("toolResult");
		expect(requestMessages.some((m) => m.role === "assistant" && m.stopReason === "length")).toBe(false);
	});

	it.each(["cancelled", "failed", "completed"] as const)(
		"preserves pair-wide projected-content rollback when prepared recovery is %s",
		async (outcome) => {
			let prepared = false;
			const harness = await createHarness({
				models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 1_000 }],
				settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", (event) => {
							prepared = true;
							if (outcome === "cancelled") return { cancel: true };
							if (outcome === "failed") return;
							return {
								compaction: {
									summary: "summary",
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
								},
							};
						});
					},
				],
			});
			harnesses.push(harness);
			const model = harness.getModel();
			const now = Date.now();
			const assistant = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) => ({
				...fauxAssistantMessage(content, { stopReason, timestamp: now }),
				api: model.api,
				provider: model.provider,
				model: model.id,
			});
			harness.sessionManager.appendMessage({ role: "user", content: "old task ".repeat(500), timestamp: now - 4 });
			harness.sessionManager.appendMessage(assistant([{ type: "text", text: "old answer ".repeat(500) }], "stop"));
			harness.sessionManager.appendMessage({ role: "user", content: "current task", timestamp: now - 2 });
			harness.sessionManager.appendMessage(
				assistant([fauxToolCall("bash", { command: "echo" }, { id: "call_recovery" })], "length"),
			);
			const resultId = harness.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "call_recovery",
				toolName: "bash",
				isError: true,
				content: [{ type: "text", text: "raw error" }],
				timestamp: now + 1,
			});
			harness.sessionManager.appendContextEdit(resultId, { content: [{ type: "text", text: "projected error" }] });
			harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
			const before = harness.sessionManager.buildSessionProjection().messages;
			const truncated = harness.session.agent.state.messages.find(
				(message): message is AssistantMessage => message.role === "assistant" && message.stopReason === "length",
			)!;
			const internals = harness.session as unknown as {
				_checkCompaction: (message: AssistantMessage, skipAbortedCheck: boolean) => Promise<boolean>;
				_runDefaultCompaction: (...args: unknown[]) => Promise<unknown>;
			};
			const failure =
				outcome === "failed"
					? vi
							.spyOn(internals, "_runDefaultCompaction")
							.mockRejectedValue(new Error("deterministic summary failure"))
					: undefined;
			try {
				expect(await internals._checkCompaction(truncated, true)).toBe(outcome === "completed");
				expect(prepared).toBe(true);
				const after = harness.sessionManager.buildSessionProjection().messages;
				if (outcome === "completed") {
					expect(after.some((m) => m.role === "toolResult")).toBe(false);
					expect(after.some((m) => m.role === "assistant" && m.stopReason === "length")).toBe(false);
				} else {
					expect(after).toEqual(before);
					expect(after.find((m) => m.role === "toolResult")?.content).toEqual([
						{ type: "text", text: "projected error" },
					]);
				}
			} finally {
				failure?.mockRestore();
			}
		},
	);
});
