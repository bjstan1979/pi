import { readFile, rm } from "node:fs/promises";
import { expect, it } from "vitest";
import { type BashToolDetails, createBashTool } from "../src/core/tools/bash.ts";

it("stores truncation metadata without duplicating output in partial or final details", async () => {
	const text = "audit-line\n".repeat(2100);
	const tool = createBashTool(process.cwd(), {
		operations: {
			exec: async (_command, _cwd, { onData }) => {
				onData(Buffer.from(text));
				return { exitCode: 0 };
			},
		},
	});
	const partials: unknown[] = [];
	const result = await tool.execute("truncation", { command: "unused" }, undefined, (update) => {
		if (update.details) partials.push(update.details);
	});
	const details = result.details as BashToolDetails;
	try {
		expect(details.truncation?.truncated).toBe(true);
		expect(details.truncation?.totalLines).toBe(2100);
		expect(details.truncation).not.toHaveProperty("content");
		expect(partials.length).toBeGreaterThan(0);
		for (const partial of partials) expect(partial).not.toHaveProperty("truncation.content");
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("audit-line") });
		expect(await readFile(details.fullOutputPath!, "utf8")).toBe(text);
	} finally {
		if (details.fullOutputPath) await rm(details.fullOutputPath, { force: true });
	}
});
