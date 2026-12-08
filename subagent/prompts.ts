/**
 * Prompt construction for spawned subagents: temp system-prompt files, pi
 * invocation lookup, and the completion/resume texts.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { recordLabel } from "./records.ts";
import { sessionFileForRecord } from "./state.ts";
import type { SubagentRecord } from "./types.ts";

/** Write the subagent's system prompt to a private temp file pi can append. */
export async function writePromptToTempFile(prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const filePath = path.join(tmpDir, "system-prompt.md");
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

/** How to invoke the pi CLI from here (bun virtual scripts and installed binaries included). */
export function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

/** The message pushed to the main agent when a subagent finishes (or fails). */
export function buildCompletionText(rec: SubagentRecord): string {
	const output = rec.lastOutput.trim() || "(no output)";
	if (rec.status === "error") {
		const detail = rec.lastError?.trim() || "(no error detail)";
		return (
			`[subagent ${recordLabel(rec)} error]\n\n` +
			`Error: ${detail}\n\n` +
			`Last output:\n${output}\n\n` +
			`Resolve it with the subagent tool: { action: "interrupt", name: "${recordLabel(rec)}", message: "<what to fix>" }, ` +
			`or inspect the full transcript with { action: "result", name: "${recordLabel(rec)}" }. ` +
			`Use { action: "forget", name: "${recordLabel(rec)}" } to discard it.`
		);
	}
	return `[subagent ${recordLabel(rec)} done]\n\n${output}`;
}

/** The first message of a resumed (interrupted) subagent run. */
export function buildResumePrompt(rec: SubagentRecord): string {
	const sessionPath = rec.sessionPath ?? sessionFileForRecord(rec);
	let hasSession = false;
	try {
		hasSession = !!sessionPath && fs.existsSync(sessionPath);
	} catch {
		// Treat an unreadable session file as missing.
	}
	if (!hasSession && (rec.task || rec.activeTask)) {
		return `[auto-resume] ${rec.task ?? rec.activeTask}`;
	}
	return (
		"[auto-resume] The pi process was stopped before your previous turn finished, so you were interrupted. " +
		"Your conversation context above is intact. Review it and continue the task from where you left off. " +
		"Do not repeat work that is already complete. When finished, report your final result."
	);
}
