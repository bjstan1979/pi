import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import type { ExtensionAPI } from "../../src/index.ts";
import { runPrintMode } from "../../src/modes/print-mode.ts";

const stdout = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => {
		stdout.lines.push(line);
	},
}));

type OutputLine = { type: string; entry?: { type: string; customType?: string; data?: string } };

function parseOutputLines(): OutputLine[] {
	return stdout.lines
		.flatMap((line) => line.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as OutputLine);
}

describe("print mode JSON output of session_start events", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		while (cleanups.length > 0) {
			cleanups.pop()?.();
		}
		stdout.lines = [];
	});

	test("streams entries appended by session_start at startup and after ctx.newSession()", async () => {
		const tempDir = join(tmpdir(), `pi-print-start-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		const faux = registerFauxProvider({ models: [{ id: "faux-1", reasoning: false }] });
		cleanups.push(() => {
			faux.unregister();
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({
			credentials: authStorage,
			modelsPath: join(tempDir, "models.json"),
		});
		const model = faux.getModel();
		modelRuntime.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			api: model.api,
			apiKey: "faux-key",
			models: [
				{
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					baseUrl: model.baseUrl,
				},
			],
		});

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: tempDir,
				modelRuntime,
				resourceLoaderOptions: {
					extensionFactories: [
						(pi: ExtensionAPI) => {
							pi.on("session_start", (event) => {
								pi.appendEntry("start-marker", event.reason);
							});
							pi.registerCommand("renew", {
								description: "start a new session",
								handler: async (_args, ctx) => {
									await ctx.newSession();
								},
							});
						},
					],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
		});

		const exitCode = await runPrintMode(runtime, { mode: "json", messages: ["/renew"] });

		expect(exitCode).toBe(0);
		const output = parseOutputLines();
		expect(output[0]?.type).toBe("session");
		const startMarkers = output
			.filter((line) => line.type === "entry_appended" && line.entry?.customType === "start-marker")
			.map((line) => line.entry?.data);
		expect(startMarkers).toEqual(["startup", "new"]);
	});

	test("drains tool-queued extension command waiting on waitForIdle and its follow-up prompt before disposing", async () => {
		const tempDir = join(tmpdir(), `pi-print-ext-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		const faux = registerFauxProvider({ models: [{ id: "faux-ext", reasoning: false }] });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("queue_deferred", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("queued command"),
			fauxAssistantMessage("post-command final"),
		]);
		const errors: string[] = [];
		cleanups.push(() => {
			faux.unregister();
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({
			credentials: authStorage,
			modelsPath: join(tempDir, "models.json"),
		});
		const model = faux.getModel();
		modelRuntime.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			api: model.api,
			apiKey: "faux-key",
			models: [
				{
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					baseUrl: model.baseUrl,
				},
			],
		});

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: tempDir,
				modelRuntime,
				resourceLoaderOptions: {
					extensionFactories: [
						(pi: ExtensionAPI) => {
							pi.registerCommand("deferred", {
								description: "wait for idle then send follow-up",
								handler: async (_args, ctx) => {
									await ctx.waitForIdle();
									pi.appendEntry("deferred-ran", { ok: true });
									await pi.sendUserMessage("follow-up prompt");
								},
							});
							pi.registerTool({
								name: "queue_deferred",
								label: "Queue Deferred",
								description: "Queue deferred command",
								parameters: Type.Object({}),
								async execute() {
									await pi.sendUserMessage("/deferred", {
										deliverAs: "followUp",
										expandPromptTemplates: true,
									});
									return { content: [{ type: "text", text: "queued" }], details: {} };
								},
							});
						},
					],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: faux.getModel(),
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
		});
		runtime.session.extensionRunner.onError((err) => {
			errors.push(`${err.extensionPath}: ${err.error}`);
		});

		const exitCode = await runPrintMode(runtime, {
			mode: "json",
			initialMessage: "Call queue_deferred",
		});

		expect(exitCode).toBe(0);
		expect(errors).toEqual([]);
		const output = parseOutputLines();
		expect(output.some((line) => line.type === "entry_appended" && line.entry?.customType === "deferred-ran")).toBe(
			true,
		);
	});
});
