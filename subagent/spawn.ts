/**
 * The spawn executor: delegates work to background pi subagents, one per task.
 * Called by the subagent tool's "spawn" action (see tools.ts).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getMaxSubagents, loadConfig, resolveSpawnOptions } from "./config.ts";
import { buildPrefillBlock } from "./prompts.ts";
import { recentReads } from "./reads.ts";
import {
	countRunningSubagents,
	existingNames,
	newSubagentId,
	recordLabel,
	sanitizeName,
	saveRecord,
	uniqueName,
} from "./records.ts";
import { startBackground } from "./runtime.ts";
import { normalizeScope } from "./scope.ts";
import { isSubagentProcess } from "./state.ts";
import { errorDetails, poolDisabledMessage } from "./tool-messages.ts";
import type { SubagentDetails, SubagentRecord, TaskAssignment } from "./types.ts";
import { EMPTY_USAGE, firstLine } from "./usage.ts";

/** Arguments accepted by the spawn tool. */
interface SpawnArgs {
	task?: string;
	name?: string;
	tasks?: unknown;
	prefillReads?: unknown;
	scope?: string | string[];
}

/** A string list from an array or a JSON/CSV string (models sometimes stringify arguments). */
function toStringArray(value: unknown): string[] | undefined {
	let arr: unknown = value;
	if (typeof arr === "string") {
		const s = arr.trim();
		if (!s) return undefined;
		try {
			arr = JSON.parse(s);
		} catch {
			arr = s.split(/[\n,]+/).map((x) => x.trim());
		}
	}
	if (!Array.isArray(arr)) return undefined;
	const out = arr.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
	return out.length > 0 ? out : undefined;
}

/**
 * Normalize the `tasks` argument. Accepts an array of task objects/strings, or a
 * JSON-encoded array string (models that stringify their arguments).
 */
function toAssignments(value: unknown): TaskAssignment[] {
	let arr: unknown = value;
	if (typeof arr === "string") {
		const s = arr.trim();
		try {
			arr = JSON.parse(s);
		} catch {
			return [];
		}
	}
	if (!Array.isArray(arr)) return [];
	const out: TaskAssignment[] = [];
	for (const item of arr) {
		if (typeof item === "string") {
			const task = item.trim();
			if (task) out.push({ task });
			continue;
		}
		if (item && typeof item === "object") {
			const o = item as { task?: unknown; name?: unknown; scope?: unknown };
			const task = (typeof o.task === "string" ? o.task : String(o.task ?? "")).trim();
			if (!task) continue;
			out.push({
				task,
				name: sanitizeName(typeof o.name === "string" ? o.name : undefined),
				scope: o.scope as string | string[] | undefined,
			});
		}
	}
	return out;
}

/** Spawn executor, called by the subagent tool's "spawn" action. */
export async function executeSpawn(pi: ExtensionAPI, params: SpawnArgs, ctx: ExtensionContext) {
	const task = params.task?.trim();
	const assignments = toAssignments(params.tasks);
	const prefillReads: string[] = toStringArray(params.prefillReads) ?? [];

	if (task && assignments.length > 0) {
		return {
			content: [{ type: "text", text: "Error: pass either task (one subagent) or tasks (many), not both." }],
			details: errorDetails(""),
			isError: true,
		};
	}
	if (!task && assignments.length === 0) {
		return {
			content: [{ type: "text", text: "Error: task or tasks is required." }],
			details: errorDetails(""),
			isError: true,
		};
	}
	if (task && !sanitizeName(params.name)) {
		return {
			content: [{ type: "text", text: "Error: name is required — give this subagent a short unique name." }],
			details: errorDetails(""),
			isError: true,
		};
	}
	if (assignments.some((a) => !a.name)) {
		return {
			content: [{ type: "text", text: "Error: every task needs a name." }],
			details: errorDetails(""),
			isError: true,
		};
	}

	if (isSubagentProcess) {
		return {
			content: [{ type: "text", text: "Nested subagents are not supported." }],
			details: errorDetails(""),
			isError: true,
		};
	}

	// Multi-task path: one independent background subagent per task, no shared
	// exploration. Tasks share the user's configuration (model, thinking level,
	// cwd, tools).
	if (assignments.length > 0) {
		const opts2 = resolveSpawnOptions(ctx);

		// Pre-check the pool before starting anything, so a batch cannot half-start.
		const poolLimit = getMaxSubagents();
		if (poolLimit === 0) {
			return {
				content: [{ type: "text", text: poolDisabledMessage() }],
				details: errorDetails(""),
				isError: true,
			};
		}
		const free = Math.max(0, poolLimit - countRunningSubagents());
		if (assignments.length > free) {
			return {
				content: [
					{
						type: "text",
						text: `This spawn has ${assignments.length} subagent task(s) but only ${free} of ${poolLimit} slots are free. Spawn fewer tasks or raise maxSubagents (/subagent config maxSubagents N).`,
					},
				],
				details: errorDetails(""),
				isError: true,
			};
		}

		const cfg2 = loadConfig();
		const allowTmp2 = cfg2.allowTmp ?? true;
		const prefillBlock = buildPrefillBlock(prefillReads, opts2.cwd);
		const lines: string[] = [];
		const names: string[] = [];
		const taken = existingNames();
		for (const assignment of assignments) {
			const record: SubagentRecord = {
				id: newSubagentId(),
				name: uniqueName(assignment.name, taken),
				model: opts2.model,
				thinkingLevel: opts2.thinkingLevel,
				systemPrompt: opts2.systemPrompt,
				cwd: opts2.cwd,
				tools: opts2.tools,
				scope: normalizeScope(opts2.cwd, assignment.scope ?? cfg2.scope),
				allowTmp: allowTmp2,
				task: assignment.task,
				status: "idle",
				createdAt: Date.now(),
				updatedAt: Date.now(),
				lastOutput: "",
				totalUsage: EMPTY_USAGE(),
			};
			saveRecord(record);
			names.push(record.name);
			const userText = prefillBlock ? `${prefillBlock}\n\n${assignment.task}` : assignment.task;
			const bg = await startBackground(pi, ctx, record, userText);
			if (!bg.started) {
				record.status = "error";
				record.lastError = bg.error;
				saveRecord(record);
				lines.push(`- ${recordLabel(record)} [error] failed to start: ${bg.error ?? "unknown error"}`);
			} else {
				lines.push(
					`- ${recordLabel(record)} [running]${record.scope ? ` · scope: ${record.scope.join(", ")}` : ""}${opts2.thinkingLevel ? ` · thinking: ${opts2.thinkingLevel}` : ""} · ${firstLine(assignment.task)}`,
				);
			}
		}
		return {
			content: [
				{
					type: "text",
					text:
						`Spawned ${assignments.length} subagent(s) in the background; each will notify you when it finishes.\n` +
						lines.join("\n") +
						`\nDo not wait or poll for them. If you need their results to continue, end your turn with a short summary of what is in flight; the harness notifies you when each finishes and wakes you up. Steer with action "interrupt", inspect with "result", forget with "forget".`,
				},
			],
			details: {
				name: names[0] ?? "",
				names,
				model: opts2.model,
				output: "",
				status: "running",
				usage: EMPTY_USAGE(),
			} as SubagentDetails,
		};
	}

	if (!task) {
		// Unreachable: the validation above requires task when no assignments exist.
		return {
			content: [{ type: "text", text: "Error: task is required." }],
			details: errorDetails(""),
			isError: true,
		};
	}

	const opts = resolveSpawnOptions(ctx);

	const poolLimit = getMaxSubagents();
	if (poolLimit === 0) {
		return {
			content: [{ type: "text", text: poolDisabledMessage() }],
			details: errorDetails(""),
			isError: true,
		};
	}
	const poolRunning = countRunningSubagents();
	if (poolRunning >= poolLimit) {
		return {
			content: [
				{
					type: "text",
					text:
						`Maximum concurrent subagents reached (${poolRunning}/${poolLimit} running). Wait for completion notifications or forget agents (action "forget") before spawning more. Raise maxSubagents in the settings (/subagent config maxSubagents N) if you need more.`,
				},
			],
			details: errorDetails(""),
			isError: true,
		};
	}

	const cfg = loadConfig();
	const scope = normalizeScope(opts.cwd, params.scope ?? cfg.scope);
	const allowTmp = cfg.allowTmp ?? true;
	if (prefillReads.length === 0 && cfg.autoPrefill !== false) {
		// The files the main agent just read are the ones the child needs
		// most; prefilling them saves the child its own reads and gives
		// every child of the batch the same cached prefix.
		prefillReads.push(...recentReads(opts.cwd));
	}
	const prefillBlock = buildPrefillBlock(prefillReads, opts.cwd);

	const record: SubagentRecord = {
		id: newSubagentId(),
		name: uniqueName(sanitizeName(params.name), existingNames()),
		model: opts.model,
		thinkingLevel: opts.thinkingLevel,
		systemPrompt: opts.systemPrompt,
		cwd: opts.cwd,
		tools: opts.tools,
		scope,
		allowTmp,
		status: "idle",
		createdAt: Date.now(),
		updatedAt: Date.now(),
		lastOutput: "",
		totalUsage: EMPTY_USAGE(),
	};
	saveRecord(record);

	const userText = prefillBlock ? `${prefillBlock}\n\n${task}` : task;
	const bg = await startBackground(pi, ctx, record, userText);
	if (!bg.started) {
		record.status = "error";
		saveRecord(record);
		return {
			content: [{ type: "text", text: bg.error ?? "Failed to start subagent." }],
			details: {
				name: record.name,
				model: record.model,
				output: "",
				status: "error",
				usage: EMPTY_USAGE(),
			} as SubagentDetails,
			isError: true,
		};
	}
	return {
		content: [
			{
				type: "text",
				text:
					`Spawned subagent ${recordLabel(record)} in the background (model: ${record.model ?? "session model"}${record.thinkingLevel ? `, thinking: ${record.thinkingLevel}` : ""}).\n` +
					(scope ? `Edit scope: ${scope.join(", ")} — writes outside are blocked.\n` : "") +
					`You will be notified when it finishes. Do not sleep or poll for it. If you need its result to continue, end your turn with a short summary of what is in flight and what remains — the completion message wakes you up. Otherwise continue your own work; read its transcript with action "result" or redirect it with "interrupt".`,
			},
		],
		details: {
			name: record.name,
			model: record.model,
			output: "",
			status: "running",
			usage: EMPTY_USAGE(),
		} as SubagentDetails,
	};
}
