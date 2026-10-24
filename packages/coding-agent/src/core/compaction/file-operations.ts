import type { AgentMessage } from "@earendil-works/pi-agent-core";

export interface FileOperations {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
	failedRead?: Set<string>;
	unconfirmedRead?: Set<string>;
	unverifiedRead?: Set<string>;
	possiblyModified?: Set<string>;
}

/** Version 1 remains the hook carryover opt-in; outcome semantics have a separate version. */
export interface FileOperationDetails {
	fileOpsVersion: 1;
	fileOpsOutcomeVersion: 2;
	readFiles: string[];
	modifiedFiles: string[];
	failedReadFiles: string[];
	unconfirmedReadFiles: string[];
	unverifiedReadFiles: string[];
	possiblyModifiedFiles: string[];
}

export function createFileOps(): FileOperations {
	return {
		read: new Set(),
		written: new Set(),
		edited: new Set(),
		failedRead: new Set(),
		unconfirmedRead: new Set(),
		unverifiedRead: new Set(),
		possiblyModified: new Set(),
	};
}

/** Only unique, name-matched completed calls establish successful reads or modifications. */
export function collectFileOperations(
	messages: AgentMessage[],
	fileOps: FileOperations = createFileOps(),
): FileOperations {
	const calls = new Map<string, { name: string; arguments: Record<string, unknown> }[]>();
	const results = new Map<string, Extract<AgentMessage, { role: "toolResult" }>[]>();
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				const list = calls.get(block.id) ?? [];
				list.push({ name: block.name, arguments: block.arguments });
				calls.set(block.id, list);
			}
		} else if (message.role === "toolResult") {
			const list = results.get(message.toolCallId) ?? [];
			list.push(message);
			results.set(message.toolCallId, list);
			// Parent success/failure says nothing about each nested operation's outcome.
			for (const call of message.nestedCalls?.calls ?? []) {
				recordFileOperation(call.name, call.arguments, call.status, fileOps);
			}
		}
	}
	for (const [id, candidates] of calls) {
		const matches = results.get(id) ?? [];
		for (const call of candidates) {
			const result =
				candidates.length === 1 && matches.length === 1 && matches[0].toolName === call.name
					? matches[0]
					: undefined;
			recordFileOperation(
				call.name,
				call.arguments,
				result?.isError === false ? "ok" : result?.isError === true ? "error" : "unfinished",
				fileOps,
			);
		}
	}
	return fileOps;
}

function recordFileOperation(
	name: string,
	args: Record<string, unknown> | undefined,
	status: string,
	fileOps: FileOperations,
): void {
	const path = typeof args?.path === "string" ? args.path : undefined;
	if (!path) return;
	if (name === "read" || name === "read_skill") {
		if (status === "ok") {
			fileOps.read.add(path);
			fileOps.unconfirmedRead?.delete(path);
			fileOps.unverifiedRead?.delete(path);
		} else if (status === "error") {
			fileOps.failedRead ??= new Set();
			fileOps.failedRead.add(path);
		} else {
			fileOps.unconfirmedRead ??= new Set();
			fileOps.unconfirmedRead.add(path);
		}
	} else if (name === "write" || name === "edit") {
		if (status === "ok") (name === "write" ? fileOps.written : fileOps.edited).add(path);
		else {
			fileOps.possiblyModified ??= new Set();
			fileOps.possiblyModified.add(path);
		}
	}
}

/** Single messages cannot prove top-level call success. Prefer collectFileOperations on a complete span. */
export function extractFileOpsFromMessage(message: AgentMessage, fileOps: FileOperations): void {
	collectFileOperations([message], fileOps);
}

/** Carry legacy lists as unverified, never retroactively infer success from current disk state. */
export function inheritFileOperationDetails(details: unknown, fileOps: FileOperations): void {
	if (!details || typeof details !== "object") return;
	const data = details as Record<string, unknown>;
	const add = (key: string, target: Set<string>): void => {
		if (Array.isArray(data[key])) for (const path of data[key]) if (typeof path === "string") target.add(path);
	};
	const verified = data.fileOpsOutcomeVersion === 2;
	fileOps.unverifiedRead ??= new Set();
	fileOps.possiblyModified ??= new Set();
	fileOps.failedRead ??= new Set();
	fileOps.unconfirmedRead ??= new Set();
	add("readFiles", verified ? fileOps.read : fileOps.unverifiedRead);
	add("modifiedFiles", verified ? fileOps.edited : fileOps.possiblyModified);
	add("failedReadFiles", fileOps.failedRead);
	add("unconfirmedReadFiles", fileOps.unconfirmedRead);
	add("unverifiedReadFiles", fileOps.unverifiedRead);
	add("possiblyModifiedFiles", fileOps.possiblyModified);
}

export function computeFileLists(fileOps: FileOperations): { readFiles: string[]; modifiedFiles: string[] } {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	return {
		readFiles: [...fileOps.read].filter((path) => !modified.has(path)).sort(),
		modifiedFiles: [...modified].sort(),
	};
}

export function getFileOperationDetails(fileOps: FileOperations): FileOperationDetails {
	const lists = computeFileLists(fileOps);
	return {
		fileOpsVersion: 1,
		fileOpsOutcomeVersion: 2,
		...lists,
		// Bound diagnostic carryover; confirmed historical successes remain cumulative.
		failedReadFiles: [...(fileOps.failedRead ?? [])].slice(-20).sort(),
		unconfirmedReadFiles: [...(fileOps.unconfirmedRead ?? [])]
			.filter((p) => !fileOps.read.has(p))
			.slice(-20)
			.sort(),
		unverifiedReadFiles: [...(fileOps.unverifiedRead ?? [])].filter((p) => !fileOps.read.has(p)).sort(),
		possiblyModifiedFiles: [...(fileOps.possiblyModified ?? [])].sort(),
	};
}

export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
	const sections: string[] = [];
	if (readFiles.length) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	if (modifiedFiles.length) sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	return sections.length ? `\n\n${sections.join("\n\n")}` : "";
}

export function formatFileOperationDetails(details: FileOperationDetails): string {
	let result = formatFileOperations(details.readFiles, details.modifiedFiles);
	for (const [tag, paths] of [
		["failed-read-files", details.failedReadFiles],
		["unconfirmed-read-files", details.unconfirmedReadFiles],
		["unverified-read-files", details.unverifiedReadFiles],
		["possibly-modified-files", details.possiblyModifiedFiles],
	] as const)
		if (paths.length) result += `\n\n<${tag}>\n${paths.join("\n")}\n</${tag}>`;
	return result
		? `\n\nFile operation evidence: read-files means a successful returned read, possibly partial and historical; not proof of full reading or current existence. Failed/unconfirmed/unverified reads are not read-files. Possibly-modified files require verification.\n${result}`
		: "";
}

/** Remove generated file lists, preserving examples inside Markdown fences. */
export function stripFileOperationTags(summary: string): string {
	const tags =
		/<(read-files|modified-files|failed-read-files|unconfirmed-read-files|unverified-read-files|possibly-modified-files)>[\s\S]*?<\/\1>/g;
	let output = "";
	let plain = "";
	let fence: string | undefined;
	const flush = (): void => {
		output += plain.replace(tags, "").replace(/^File operation evidence: read-files means.*\n?/gm, "");
		plain = "";
	};
	for (const line of summary.split(/(?<=\n)/)) {
		const marker = line.match(/^\s*(`{3,}|~{3,})/);
		if (fence) {
			output += line;
			if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = undefined;
		} else if (marker) {
			flush();
			fence = marker[1];
			output += line;
		} else plain += line;
	}
	flush();
	return output.trim();
}
