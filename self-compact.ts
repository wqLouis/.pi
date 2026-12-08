/**
 * Self-compaction: the agent summarizes itself inside its own conversation prefix.
 *
 * pi's built-in compaction makes a separate one-off request: a dedicated
 * summarization system prompt plus the whole conversation serialized into one
 * user message (tool results truncated). That request's prefix never matches
 * anything the provider cached, and pi disables cache writes for it, so the
 * full session is re-uploaded at standard input prices.
 *
 * This extension instead replays the conversation prefix exactly as the
 * session sent it — same system prompt, same messages, same session routing
 * id, cache markers enabled — and appends a single "compact yourself"
 * instruction. With a warm provider prompt cache the conversation is served
 * as a cheap cache read instead of a full re-prefill.
 *
 * Anything unexpected (empty or partial summary, API error, abort) falls
 * back to pi's built-in compaction by returning undefined.
 */

import * as fs from "node:fs";
import { getCurrentTools, type Tool } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { convertToLlm, type FileOperations } from "@earendil-works/pi-coding-agent";

const SUMMARIZE_INSTRUCTIONS = `The conversation above is about to be replaced by a summary of itself. Write that summary now: a structured context checkpoint that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.

Output ONLY the summary — do not continue the work, do not ask questions, do not call tools, do not add commentary.`;

const UPDATE_INSTRUCTIONS = `The conversation above contains NEW messages to incorporate into the existing summary provided in <previous-summary> tags. Write the updated summary; it replaces the previous one.

RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.

Output ONLY the updated summary — do not continue the work, do not ask questions, do not call tools, do not add commentary.`;

/** Dump the raw response on a fallback so the failure can be inspected. */
function dumpResponse(note: string, response: unknown): string | undefined {
	try {
		const file = `/tmp/self-compact-fallback-${Date.now()}.json`;
		fs.writeFileSync(file, JSON.stringify({ note, response }, null, 2), "utf-8", { mode: 0o600 });
		return file;
	} catch {
		return undefined;
	}
}

/** The <read-files>/<modified-files> block pi appends to summaries. */
function fileBlock(fileOps: FileOperations): string {
	const modified = [...new Set([...fileOps.written, ...fileOps.edited])].sort();
	const read = [...fileOps.read].filter((file) => !modified.includes(file)).sort();
	const parts: string[] = [];
	if (read.length > 0) parts.push("<read-files>\n" + read.join("\n") + "\n</read-files>");
	if (modified.length > 0) parts.push("<modified-files>\n" + modified.join("\n") + "\n</modified-files>");
	return parts.length > 0 ? "\n\n" + parts.join("\n\n") : "";
}

export default function (pi: ExtensionAPI) {
	// The tools the session's requests declare. The replay must carry the same
	// declarations: serving backends render tools into the prompt before the
	// conversation, so a tool-less replay diverges from the cached prefix and
	// forces a full prefill.
	let lastTools: Tool[] | undefined;
	pi.on("context_with_system", (event) => {
		try {
			lastTools = getCurrentTools(event.messages as Parameters<typeof getCurrentTools>[0]);
		} catch {
			// Keep the previous capture.
		}
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const fallback = (reason: string) => {
			if (ctx.hasUI) ctx.ui.notify(`Self-compaction fell back to the built-in summarizer (${reason}).`, "warning");
			return undefined;
		};
		const { preparation, customInstructions, signal } = event;
		const toSummarize = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
		const model = ctx.model;
		if (toSummarize.length === 0 || !model) return undefined;

		let instruction = preparation.previousSummary
			? UPDATE_INSTRUCTIONS +
				"\n\n<previous-summary>\n" +
				preparation.previousSummary +
				"\n</previous-summary>"
			: SUMMARIZE_INSTRUCTIONS;
		if (customInstructions && customInstructions.trim()) {
			instruction += "\n\nAdditional focus: " + customInstructions.trim();
		}

		const replay = convertToLlm(toSummarize);
		const instructionMessage = {
			role: "user" as const,
			content: [{ type: "text" as const, text: instruction }],
			timestamp: Date.now(),
		};
		// The session's requests carry the system prompt; if the replay already
		// starts with one (a mid-conversation patch the projection kept), do not
		// duplicate it.
		const hasLeadingSystem = replay.length > 0 && replay[0].role === "system";
		const context = {
			...(hasLeadingSystem ? {} : { systemPrompt: ctx.getSystemPrompt() || undefined }),
			messages: [...replay, instructionMessage],
			...(lastTools && lastTools.length > 0 ? { tools: lastTools } : {}),
		};

		let response;
		try {
			response = await ctx.modelRegistry.complete(model, context, {
				signal,
				// Same routing id as the session's own requests, so the provider
				// routes this to the same cache slot. Cache markers stay enabled
				// (default retention) — that is what makes the prefix readable.
				sessionId: ctx.sessionManager.getSessionId(),
				// A replay must never replace the real conversation's
				// server-side continuation state.
				disableContinuation: true,
				// The summary is text; a tool call here would be a failed
				// compaction (tool_choice is a decode constraint, not prompt
				// content, so the cached prefix is unaffected).
				toolChoice: "none",
			});
		} catch (error) {
			// Built-in compaction takes over.
			return fallback(error instanceof Error ? error.message : String(error));
		}
		// A length stop carries partial text and must not become a checkpoint.
		if (response.stopReason === "error") return fallback(`provider error: ${response.errorMessage ?? "unknown"}`);
		if (response.stopReason === "length") {
			const dump = dumpResponse("length stop", response);
			return fallback(`summary hit the token cap${dump ? `; dumped to ${dump}` : ""}`);
		}

		const summary = response.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map((block) => block.text)
			.join("\n")
			.trim();
		if (!summary) {
			const blocks = response.content.map((block) => block.type).join(",") || "(none)";
			const dump = dumpResponse("empty summary", response);
			return fallback(
				`empty summary (stop=${response.stopReason}, blocks=[${blocks}])${dump ? `; dumped to ${dump}` : ""}`,
			);
		}

		if (ctx.hasUI && response.usage) {
			ctx.ui.notify(
				"Self-compacted: " +
					response.usage.input +
					" fresh input tokens, " +
					response.usage.cacheRead +
					" cache-read tokens.",
				"info",
			);
		}

		return {
			compaction: {
				summary: summary + fileBlock(preparation.fileOps),
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				usage: response.usage,
			},
		};
	});
}
