/**
 * The subagent tool: one entry point for spawning and managing subagents.
 *
 * Dispatches on `action`: spawn | list | result | interrupt | scope |
 * forget | config. The spawn executor lives in spawn.ts.
 */

import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { configFile, getMaxAutoResumes, getMaxSubagents, loadConfig } from "./config.ts";
import { DEFAULT_SUBAGENT_PROMPT } from "./constants.ts";
import {
	countRunningSubagents,
	findRecordByName,
	loadRecord,
	readTranscript,
	recordLabel,
	saveRecord,
} from "./records.ts";
import { interruptRunning, running, startBackground, stopRunning } from "./runtime.ts";
import { executeSpawn } from "./spawn.ts";
import { normalizeScope, writeScopeFile } from "./scope.ts";
import { recordFile, scopeFile, sessionFileForRecord, subagentDir } from "./state.ts";
import { errorDetails, poolLimitText } from "./tool-messages.ts";
import type { SubagentDetails, SubagentRecord } from "./types.ts";
import { EMPTY_USAGE, firstLine, formatUsage } from "./usage.ts";

type SubagentAction = "spawn" | "list" | "result" | "interrupt" | "scope" | "forget" | "config";

/** Arguments accepted by the subagent tool. */
interface SubagentArgs {
	action: SubagentAction;
	name?: string;
	task?: string;
	tasks?: unknown;
	prefillReads?: unknown;
	scope?: string | string[];
	message?: string;
	clear?: boolean;
	allowTmp?: boolean;
}

const ScopeUnion = Type.Union([
	Type.String({
		description:
			"A directory or file path (relative paths resolve against the subagent's cwd; reads are always unrestricted).",
	}),
	Type.Array(Type.String({ description: "A directory or file path." }), { minItems: 1 }),
]);

const SubagentParams = Type.Object({
	action: Type.Union([
		Type.Literal("spawn"),
		Type.Literal("list"),
		Type.Literal("result"),
		Type.Literal("interrupt"),
		Type.Literal("scope"),
		Type.Literal("forget"),
		Type.Literal("config"),
	], { description: "Which operation to perform." }),
	name: Type.Optional(
		Type.String({
			description:
				"Subagent handle (exact name or unique prefix). For spawn: the new subagent's short, unique name. For result/interrupt/scope/forget: the target subagent.",
		}),
	),
	task: Type.Optional(
		Type.String({ description: "spawn: the task to delegate to the subagent (use tasks for multiple)." }),
	),
	tasks: Type.Optional(
		Type.Union([
			Type.Array(
				Type.Object({
					task: Type.String({ description: "The implementation task for this subagent.", minLength: 1 }),
					name: Type.String({ description: "Short, unique, human-readable name for this subagent." }),
					scope: Type.Optional(ScopeUnion),
				}),
				{ minItems: 1 },
			),
			Type.String({ description: "A JSON-encoded array of task objects (accepted for models that stringify array arguments)." }),
		], { description: "spawn: one subagent per task, run in parallel." }),
	),
	prefillReads: Type.Optional(
		Type.Union([
			Type.Array(
				Type.String({
					description:
						"File paths to read once now and inject verbatim into every spawned subagent's context (before the task), so subagents don't each issue their own reads. The identical prefix maximizes provider prompt-cache hits across parallel subagents.",
				}),
				{ minItems: 1 },
			),
			Type.String({ description: "A JSON-encoded array of file paths (accepted for models that stringify array arguments)." }),
		], { description: "spawn: files prefilled into every child." }),
	),
	scope: Type.Optional(
		ScopeUnion,
	),
	message: Type.Optional(
		Type.String({ description: "interrupt: the urgent instruction to deliver immediately after interrupting the subagent." }),
	),
	clear: Type.Optional(
		Type.Boolean({ description: "scope: remove the edit scope entirely, restoring unrestricted writes." }),
	),
	allowTmp: Type.Optional(
		Type.Boolean({ description: "scope: whether writes to the system temp dir are allowed while a scope is set." }),
	),
});

const SUBAGENT_DESCRIPTION =
	"Spawn and manage background pi subagents, each in its own session. " +
	"Actions: " +
	"spawn — delegate work (pass task + name for one subagent, or tasks: [{ task, name, scope? }] for parallel ones; every spawn is asynchronous and the completion auto-bubbles; do NOT sleep or poll); " +
	"list — status, model, usage and latest output of all subagents; " +
	"result { name } — full transcript of one subagent; " +
	"interrupt { name, message } — steer now: the in-flight turn is killed and the subagent resumes with your message and full context; " +
	"scope { name, scope?|clear?|allowTmp? } — change a subagent's edit scope live (no restart needed); " +
	"forget { name } — kill and delete a subagent and its session; " +
	"config — effective configuration and current usage. " +
	"Model, thinking level, cwd, and tools are user configuration (/subagent config) — the tool only chooses the tasks. " +
	"Names are short, unique handles; exact name or unique prefix works.";

const SUBAGENT_GUIDELINES = [
	"Spawn with action 'spawn': task + name for one subagent, or tasks (array of { task, name?, scope? }) to run independent subagents in parallel. Give every subagent a short unique name and, for parallel ones, a narrow edit scope so they cannot collide on the same files. The name is the handle the other actions use.",
	"Pass prefillReads (file paths) when several subagents need the same files: they are read once and injected into every child, so the batch shares a cached prompt prefix.",
	"Spawns are asynchronous: never sleep or poll. If you need a result to continue, end your turn with a short summary of what is in flight; the completion notification wakes you.",
	"Steer a running subagent with action 'interrupt' (it continues with its full previous context; any in-flight turn is killed immediately). Inspect transcripts with action 'result'. When a subagent errors (you receive a subagent-error message or a failed result), resolve it by steering it to fix the error or by respawning — don't give up.",
	"Use action 'scope' to widen or narrow a subagent's write scope after spawning — it takes effect immediately, even for a running subagent. Use clear: true to allow writes anywhere again.",
];

function unknownName(name: string | undefined) {
	return {
		content: [
			{
				type: "text",
				text: name
					? `Unknown subagent "${name}". Spawn one first with action "spawn".`
					: "name is required — pass the subagent's name (exact name or unique prefix).",
			},
		],
		details: errorDetails(name ?? ""),
		isError: true,
	};
}

/** list — status, model, usage and latest output of every subagent record. */
function listAction() {
	const records: SubagentRecord[] = [];
	try {
		for (const file of fs.readdirSync(subagentDir())) {
			if (!file.endsWith(".json")) continue;
			const rec = loadRecord(file.slice(0, -5));
			if (rec) records.push(rec);
		}
	} catch {
		// No subagent dir yet.
	}
	records.sort((a, b) => b.createdAt - a.createdAt);

	const out: string[] = [];
	const maxSubagents = getMaxSubagents();
	out.push(`Running: ${countRunningSubagents()}/${poolLimitText(maxSubagents)} · total spawned: ${records.length}`);
	if (records.length === 0) {
		out.push("No subagents spawned yet. Use action \"spawn\" to delegate work.");
	} else {
		out.push(`${records.length} subagent(s):`);
		for (const rec of records) {
			const usage = formatUsage(rec.totalUsage, rec.model);
			out.push(
				`- ${recordLabel(rec)} [${rec.status}] · model: ${rec.model ?? "session"}${rec.thinkingLevel ? ` · thinking: ${rec.thinkingLevel}` : ""} · created: ${new Date(rec.createdAt).toLocaleString()}` +
						(rec.pendingMessages?.length ? `\n  queued messages: ${rec.pendingMessages.length}` : "") +
						`\n  last output: ${firstLine(rec.lastOutput).slice(0, 120) || "(none)"}` +
						(usage ? `\n  usage: ${usage}` : ""),
			);
		}
	}

	return {
		content: [{ type: "text" as const, text: out.join("\n") }],
		details: {
			subagents: records.map((rec) => ({
				name: rec.name,
				status: rec.status,
				model: rec.model,
				createdAt: rec.createdAt,
				lastOutput: firstLine(rec.lastOutput),
				usage: rec.totalUsage,
			})),
		},
	};
}

/** result — full transcript of one subagent. */
function resultAction(p: SubagentArgs) {
	const record = p.name ? findRecordByName(p.name) : undefined;
	if (!record) return unknownName(p.name);

	const transcript = readTranscript(record.id) || record.lastOutput || "(no transcript available)";
	const usage = formatUsage(record.totalUsage, record.model);
	const text = `${transcript}${usage ? `\n\n[usage: ${usage}]` : ""}`;
	return {
		content: [{ type: "text" as const, text }],
		details: {
			name: record.name,
			model: record.model,
			output: record.lastOutput,
			status: record.status,
			usage: record.totalUsage,
		} as SubagentDetails,
	};
}

/** interrupt — steer a subagent immediately. */
async function interruptAction(pi: ExtensionAPI, ctx: ExtensionContext, p: SubagentArgs) {
	const message = p.message?.trim();
	if (!message) {
		return {
			content: [{ type: "text" as const, text: "Error: message is required." }],
			details: errorDetails(p.name ?? ""),
			isError: true,
		};
	}
	const record = p.name ? findRecordByName(p.name) : undefined;
	if (!record) return unknownName(p.name);

	const emergencyText = `[emergency] ${message}`;
	const outcome = await interruptRunning(record, emergencyText);
	record.donePushedAt = undefined;
	saveRecord(record);

	if (outcome !== "aborted") {
		const started = await startBackground(pi, ctx, record, emergencyText);
		if (!started.started) {
			return {
				content: [{ type: "text" as const, text: started.error ?? "Failed to start the subagent turn." }],
				details: {
					name: p.name,
					model: record.model,
					output: "",
					status: "error",
					usage: record.totalUsage,
				} as SubagentDetails,
				isError: true,
			};
		}
	}
	return {
		content: [
			{
				type: "text" as const,
				text:
					outcome === "aborted"
						? `Interrupted subagent ${recordLabel(record)} with pi's abort and pushed your message into the same session — the in-flight tool call/stream was aborted and it is now running your instruction with full prior context. The result will auto-bubble when it finishes.`
						: outcome === "restarted"
							? `Interrupted subagent ${recordLabel(record)} (hard process restart) and pushed your message immediately. The result will auto-bubble when it finishes.`
							: `Subagent ${recordLabel(record)} was not running; pushed the message as a new turn. The result will auto-bubble when it finishes.`,
			},
		],
		details: {
			name: p.name,
			model: record.model,
			output: "",
			status: "running",
			usage: record.totalUsage,
		} as SubagentDetails,
	};
}

/** scope — change a subagent's edit scope, live. */
function scopeAction(p: SubagentArgs) {
	const record = p.name ? findRecordByName(p.name) : undefined;
	if (!record) return unknownName(p.name);

	const clear = p.clear === true;
	const hasScope = p.scope !== undefined && p.scope !== null;
	if (!clear && !hasScope && typeof p.allowTmp !== "boolean") {
		return {
			content: [
				{
					type: "text" as const,
					text: `Nothing to change. Pass scope: "<path>" (or an array), clear: true, or allowTmp: true|false.`,
				},
			],
			details: { name: record.name, output: "", status: record.status, usage: record.totalUsage } as SubagentDetails,
			isError: true,
		};
	}
	if (clear) {
		record.scope = undefined;
	} else if (hasScope) {
		const normalized = normalizeScope(record.cwd, p.scope as string | string[]);
		if (!normalized || normalized.length === 0) {
			return {
				content: [{ type: "text" as const, text: "Error: scope must contain at least one path." }],
				details: { name: record.name, output: "", status: record.status, usage: record.totalUsage } as SubagentDetails,
				isError: true,
			};
		}
		record.scope = normalized;
	}
	if (typeof p.allowTmp === "boolean") record.allowTmp = p.allowTmp;
	saveRecord(record);
	writeScopeFile(record);
	const scopeText = record.scope && record.scope.length > 0 ? record.scope.join(", ") : "(none — writes unrestricted)";
	const live = record.status === "running" || running.has(record.id);
	return {
		content: [
			{
				type: "text" as const,
				text:
					`Edit scope for subagent ${recordLabel(record)} is now: ${scopeText}` +
						(record.scope && record.scope.length > 0
							? ` (temp writes ${record.allowTmp === false ? "blocked" : "allowed"})`
							: "") +
						(live
							? `\nThe change is live: the running subagent re-reads its scope before every write/edit.`
							: `\nIt applies to the subagent's next turn.`),
			},
		],
		details: {
			name: record.name,
			model: record.model,
			output: "",
			status: record.status,
			usage: record.totalUsage,
		} as SubagentDetails,
	};
}

/** forget — kill and delete a subagent and its session. */
async function forgetAction(p: SubagentArgs) {
	const record = p.name ? findRecordByName(p.name) : undefined;
	if (!record) {
		return {
			content: [
				{ type: "text" as const, text: p.name ? `Unknown subagent "${p.name}".` : "name is required — pass the subagent's name." },
			],
			details: errorDetails(p.name ?? ""),
			isError: true,
		};
	}
	// Interrupt first, delete afterwards: a running subagent is stopped
	// cleanly (no error notification bubbling up to the main agent) and
	// its files are removed once it is gone.
	await stopRunning(record);
	let removed = 0;
	for (const file of [recordFile(record.id), sessionFileForRecord(record), scopeFile(record.id)]) {
		try {
			fs.unlinkSync(file);
			removed++;
		} catch {
			// Already gone.
		}
	}
	return {
		content: [{ type: "text" as const, text: `Forgot subagent ${recordLabel(record)} (removed ${removed} file(s)).` }],
		details: {
			name: p.name,
			output: "",
			status: "idle",
			usage: EMPTY_USAGE(),
		} as SubagentDetails,
	};
}

/** config — effective configuration and current usage. */
function configAction(ctx: ExtensionContext) {
	const cfg = loadConfig();
	const sessionModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	const runningCount = countRunningSubagents();
	const maxSubagents = getMaxSubagents();
	const out: string[] = [];
	out.push(`Config file: ${configFile()}`);
	out.push(`User-configured model: ${cfg.model ?? "(not set — inherits session model)"}`);
	out.push(`Current session model: ${sessionModel ?? "(none)"}`);
	out.push(`Effective model for new subagents: ${cfg.model ?? sessionModel ?? "(none)"}`);
	out.push(`Thinking level: ${cfg.thinkingLevel ?? "(model default)"}`);
	out.push(`Custom system prompt: ${cfg.systemPrompt ? `set (${cfg.systemPrompt.length} chars)` : `(default, ${DEFAULT_SUBAGENT_PROMPT.length} chars)`}`);
	out.push(`Working directory: ${cfg.cwd ?? "(current directory)"}`);
	out.push(`Tool allowlist: ${cfg.tools ?? "(all tools)"}`);
	out.push(`Subagents running: ${runningCount}/${poolLimitText(maxSubagents)} (maxSubagents)`);
	out.push(
		`Default edit scope: ${cfg.scope ? (Array.isArray(cfg.scope) ? cfg.scope.join(", ") : cfg.scope) : "(none — full access)"}`,
	);
	out.push(`Allow temp writes: ${cfg.allowTmp === false ? "no" : "yes"}`);
	out.push(`Auto-resume on session resume: ${cfg.autoResume === false ? "no" : "yes"} (limit ${getMaxAutoResumes()})`);
	out.push("Set the model with `/subagent model <provider/id>`; open the panel with `/subagent config` to set the thinking level and limits.");
	return {
		content: [{ type: "text" as const, text: out.join("\n") }],
		details: {
			config: cfg,
			sessionModel,
			effectiveModel: cfg.model ?? sessionModel,
			runningSubagents: runningCount,
			maxSubagents,
			defaultScope: cfg.scope,
			allowTmp: cfg.allowTmp !== false,
		},
	};
}

export function registerMainTools(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: SUBAGENT_DESCRIPTION,
		promptSnippet: "Spawn and manage background subagents (action: spawn/list/result/interrupt/scope/forget/config)",
		promptGuidelines: SUBAGENT_GUIDELINES,
		parameters: SubagentParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = params as SubagentArgs;
			switch (p.action) {
				case "spawn":
					return executeSpawn(pi, p, ctx);
				case "list":
					return listAction();
				case "result":
					return resultAction(p);
				case "interrupt":
					return interruptAction(pi, ctx, p);
				case "scope":
					return scopeAction(p);
				case "forget":
					return forgetAction(p);
				case "config":
					return configAction(ctx);
				default:
					return {
						content: [
							{
								type: "text" as const,
								text: `Unknown action "${String(p.action)}". Use one of: spawn, list, result, interrupt, scope, forget, config.`,
							},
						],
						details: errorDetails(""),
						isError: true,
					};
			}
		},
	});
}
