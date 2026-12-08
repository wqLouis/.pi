/**
 * Subagent configuration: persistence in `~/.pi/agent/subagent-config.json`
 * and the spawn-option resolution that applies it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_AUTO_RESUMES, DEFAULT_MAX_SUBAGENTS, DEFAULT_SUBAGENT_PROMPT } from "./constants.ts";
import { isThinkingLevel } from "./models.ts";
import type { SubagentConfig } from "./types.ts";

/** Parse the comma/space-separated tools setting into a list of names or modifiers. */
export function parseToolList(value?: string): string[] {
	if (!value) return [];
	return [...new Set(value.split(/[,\s]+/).map((name) => name.trim()).filter(Boolean))];
}

/** Store a tool selection as the comma-separated form `--tools` accepts. Empty means inherit defaults. */
export function formatToolList(names: string[]): string | undefined {
	const unique = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
	return unique.length > 0 ? unique.join(",") : undefined;
}

export function configFile(): string {
	return path.join(getAgentDir(), "subagent-config.json");
}

export function loadConfig(): SubagentConfig {
	try {
		const raw = fs.readFileSync(configFile(), "utf-8");
		const cfg = JSON.parse(raw) as SubagentConfig;
		if (cfg && typeof cfg === "object") return cfg;
	} catch {
		// Missing/invalid config: use built-in defaults.
	}
	return {};
}

export function saveConfig(cfg: SubagentConfig): void {
	fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2), { encoding: "utf-8", mode: 0o600 });
}

/** Concurrent subagents allowed. 0 disables spawning: a spawn is refused. */
export function getMaxSubagents(): number {
	const cfg = loadConfig();
	if (typeof cfg.maxSubagents === "number" && Number.isFinite(cfg.maxSubagents) && cfg.maxSubagents >= 0)
		return Math.floor(cfg.maxSubagents);
	const env = process.env.PI_SUBAGENT_MAX_SUBAGENTS;
	if (env !== undefined && env !== "") {
		const parsed = Number(env);
		if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
	}
	return DEFAULT_MAX_SUBAGENTS;
}

export function getAutoResume(): boolean {
	return loadConfig().autoResume !== false;
}

export function getMaxAutoResumes(): number {
	const cfg = loadConfig();
	if (typeof cfg.maxAutoResumes === "number" && Number.isFinite(cfg.maxAutoResumes) && cfg.maxAutoResumes >= 0)
		return Math.floor(cfg.maxAutoResumes);
	return DEFAULT_MAX_AUTO_RESUMES;
}

export interface ResolvedSpawnOptions {
	model?: string;
	systemPrompt: string;
	cwd: string;
	tools?: string;
	/** Thinking level for the subagent; undefined lets the model default apply. */
	thinkingLevel?: ThinkingLevel;
}

/**
 * Resolve the user's configuration into spawn options. Model, thinking level,
 * system prompt, cwd, and tools are all user configuration.
 */
export function resolveSpawnOptions(ctx: ExtensionContext): ResolvedSpawnOptions {
	const cfg = loadConfig();
	const sessionModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	const systemPrompt = (cfg.systemPrompt ?? "").trim();
	return {
		model: cfg.model ?? sessionModel,
		systemPrompt: systemPrompt || DEFAULT_SUBAGENT_PROMPT,
		cwd: cfg.cwd ?? ctx.cwd,
		tools: cfg.tools,
		thinkingLevel: isThinkingLevel(cfg.thinkingLevel) ? cfg.thinkingLevel : undefined,
	};
}
