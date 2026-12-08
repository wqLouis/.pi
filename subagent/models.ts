/**
 * Model identity helpers: registry lookups and the thinking levels a model
 * supports (for the settings panel).
 */

import { getSupportedThinkingLevels, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** All thinking levels pi understands, in ascending order. */
export const ALL_THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Short descriptions mirroring pi's built-in thinking selector. */
export const THINKING_LEVEL_DESCRIPTIONS: Record<ThinkingLevel, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning (~1k tokens)",
	low: "Light reasoning (~2k tokens)",
	medium: "Moderate reasoning (~8k tokens)",
	high: "Deep reasoning (~16k tokens)",
	xhigh: "Extra-high reasoning (~32k tokens)",
	max: "Maximum reasoning",
};

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (ALL_THINKING_LEVELS as readonly string[]).includes(value);
}

/** Split `provider/id` into its parts (id may itself contain slashes). */
export function splitModelLabel(label: string | undefined): { provider: string; id: string } | undefined {
	if (!label || !label.includes("/")) return undefined;
	const [provider, ...rest] = label.split("/");
	const id = rest.join("/");
	return provider && id ? { provider, id } : undefined;
}

/** Resolve a `provider/id` label against pi's model registry. */
export function resolveRegisteredModel(ctx: ExtensionContext, label: string | undefined): Model<any> | undefined {
	const parts = splitModelLabel(label);
	if (!parts) return undefined;
	try {
		return ctx.modelRegistry.find(parts.provider, parts.id);
	} catch {
		return undefined;
	}
}

/**
 * Thinking levels the given model supports. Falls back to every level when the
 * model cannot be resolved.
 */
export function supportedThinkingLevels(ctx: ExtensionContext, label: string | undefined): ModelThinkingLevel[] {
	const model = resolveRegisteredModel(ctx, label);
	if (!model) return [...ALL_THINKING_LEVELS];
	try {
		const levels = getSupportedThinkingLevels(model);
		return levels.length > 0 ? levels : [...ALL_THINKING_LEVELS];
	} catch {
		return [...ALL_THINKING_LEVELS];
	}
}
