/**
 * Token maxxing boost — an opt-in system-prompt boost.
 *
 * OFF (default): pi's normal behaviour. ON: the main agent delegates general
 * work to subagents and keeps its own context clean. It is a toggle, not a
 * mode you pick from a list: `/tokenmaxxing` turns it on and off.
 *
 * While ON, the footer is replaced with one that shows the boost beside the
 * model's thinking-effort readout, rendered as an animated rainbow. The
 * state is kept across compaction and only changes on an explicit toggle.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const CUSTOM_TYPE = "token-maxxing";
const SECTION_NAME = "token_maxxing";
const MARKER = "## TOKEN MAXXING BOOST — DELEGATE";
const BOOST_TEXT = "token maxxing";

/**
 * The boost preset: a short standing instruction to delegate general work to
 * subagents and keep the main context clean. Tool-specific habits (codemode
 * scripts, background jobs) live in the tools' own prompt guidance, so the
 * preset does not repeat them.
 */
export function buildTokenMaxxingPrompt(): string {
	return `${MARKER}

You are the lead agent with the token maxxing boost active. Your context is
the most expensive resource in the system, so you protect it by delegating.

Rules:
1. Use subagents for general tasks — exploration, implementation, fixes, and
   other heavy work. Delegate instead of doing it yourself.
2. Spawn independent subagents in parallel. Give each a unique name, a clear
   task, and the files it may touch.
3. Stay in charge: check what each subagent produced, and integrate or correct
   its work when needed.

The goal is maximum useful work per token of main-agent context, not maximum
speed at the cost of quality.`;
}

/** Subagent children have no user and must not recurse or restyle the footer. */
const IS_SUBAGENT = Boolean(process.env.PI_SUBAGENT_ID) || Number(process.env.PI_SUBAGENT_DEPTH ?? "0") > 0;

function readPersistedBoost(ctx: ExtensionContext): boolean | undefined {
	for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
		if (entry.type !== "custom" || entry.customType !== CUSTOM_TYPE) continue;
		const data = entry.data as { on?: unknown } | undefined;
		if (typeof data?.on === "boolean") return data.on;
	}
	return undefined;
}

// --- animated rainbow -----------------------------------------------------

const RAINBOW_INTERVAL_MS = 150;
const RAINBOW_PHASE_STEP = 6;
let animTimer: ReturnType<typeof setInterval> | undefined;
let animPhase = 0;
let animTui: { requestRender(): void } | undefined;

/** 24-bit ANSI foreground for a hue (degrees), full saturation, fixed lightness. */
function hslToAnsi(hue: number): string {
	const l = 0.62;
	const c = 1 - Math.abs(2 * l - 1);
	const hp = ((((hue % 360) + 360) % 360) / 60);
	const x = c * (1 - Math.abs((hp % 2) - 1));
	let r = 0, g = 0, b = 0;
	if (hp < 1) { r = c; g = x; }
	else if (hp < 2) { r = x; g = c; }
	else if (hp < 3) { g = c; b = x; }
	else if (hp < 4) { g = x; b = c; }
	else if (hp < 5) { r = x; b = c; }
	else { r = c; b = x; }
	const m = l - c / 2;
	const to255 = (v: number) => Math.round((v + m) * 255);
	return `\x1b[38;2;${to255(r)};${to255(g)};${to255(b)}m`;
}

function rainbowStatus(text: string, phase: number): string {
	const step = 360 / Math.max(1, text.length);
	let out = "";
	for (let i = 0; i < text.length; i++) out += hslToAnsi(i * step + phase) + text[i];
	return out + "\x1b[0m";
}

function stopAnim(): void {
	if (animTimer) {
		clearInterval(animTimer);
		animTimer = undefined;
	}
	animTui = undefined;
}

function startAnim(tui: { requestRender(): void }): void {
	stopAnim();
	animTui = tui;
	animTimer = setInterval(() => {
		animPhase = (animPhase + RAINBOW_PHASE_STEP) % 360;
		animTui?.requestRender();
	}, RAINBOW_INTERVAL_MS);
}

// --- footer ---------------------------------------------------------------

const fmtTokens = (n: number): string => (n < 1000 ? String(n) : `${(n / 1000).toFixed(1)}k`);

/**
 * Build the boost footer: the default layout (cwd line, stats line, status
 * line) with the rainbow boost appended beside the model • thinking readout.
 * Reads live data from ctx each render.
 */
function renderBoostFooter(
	theme: { fg(color: string, text: string): string },
	footerData: {
		getGitBranch(): string | undefined;
		getAvailableProviderCount(): number;
		getExtensionStatuses(): Map<string, string>;
	},
	ctx: ExtensionContext,
	width: number,
): string[] {
	let cwd = ctx.sessionManager.getCwd();
	const home = process.env.HOME || process.env.USERPROFILE;
	if (home && cwd.startsWith(home)) cwd = "~" + cwd.slice(home.length);
	const branch = footerData.getGitBranch();
	if (branch) cwd += ` (${branch})`;
	const sessionName = ctx.sessionManager.getSessionName();
	if (sessionName) cwd += ` • ${sessionName}`;
	const pwdLine = truncateToWidth(theme.fg("dim", cwd), width, theme.fg("dim", "..."));

	// Usage totals + latest cache-hit rate, mirroring the built-in footer.
	let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0;
	let latestCacheHitRate: number | undefined;
	const addUsage = (u: any) => {
		if (!u) return;
		input += u.input || 0;
		output += u.output || 0;
		cacheRead += u.cacheRead || 0;
		cacheWrite += u.cacheWrite || 0;
		cost += u.cost?.total || 0;
	};
	for (const entry of ctx.sessionManager.getEntries() as any[]) {
		if (entry.type === "usage") addUsage(entry.usage);
		else if (entry.type === "message" && entry.message?.role === "assistant") {
			addUsage(entry.message.usage);
			const m = entry.message.usage;
			const promptTokens = (m?.input || 0) + (m?.cacheRead || 0) + (m?.cacheWrite || 0);
			latestCacheHitRate = promptTokens > 0 ? ((m?.cacheRead || 0) / promptTokens) * 100 : undefined;
		} else if (entry.type === "message" && entry.message?.role === "toolResult") addUsage(entry.message.usage);
		else if ((entry.type === "branch_summary" || entry.type === "compaction")) addUsage(entry.usage);
	}

	const statsParts: string[] = [];
	if (input) statsParts.push(`↑${fmtTokens(input)}`);
	if (output) statsParts.push(`↓${fmtTokens(output)}`);
	if (cacheRead) statsParts.push(`R${fmtTokens(cacheRead)}`);
	if (cacheWrite) statsParts.push(`W${fmtTokens(cacheWrite)}`);
	if ((cacheRead > 0 || cacheWrite > 0) && latestCacheHitRate !== undefined)
		statsParts.push(`CH${latestCacheHitRate.toFixed(1)}%`);
	if (cost) statsParts.push(`$${cost.toFixed(3)}`);

	const cu = ctx.getContextUsage();
	const contextWindow = cu?.contextWindow ?? ctx.model?.contextWindow ?? 0;
	const percentValue = cu?.percent ?? 0;
	const percentStr = cu?.percent != null ? percentValue.toFixed(1) : "?";
	let contextStr = `${percentStr}/${fmtTokens(contextWindow)}`;
	if (percentValue > 90) contextStr = theme.fg("error", contextStr);
	else if (percentValue > 70) contextStr = theme.fg("warning", contextStr);
	statsParts.push(contextStr);
	let statsLeft = statsParts.join(" ");

	// Right side: model • thinking, then the rainbow boost.
	const modelName = ctx.model?.id || "no-model";
	let modelThinking = modelName;
	if (ctx.model?.reasoning) {
		const tl = ctx.thinkingLevel || "off";
		modelThinking = tl === "off" ? `${modelName} • thinking off` : `${modelName} • ${tl}`;
	}
	let rightPlain = modelThinking;
	if (footerData.getAvailableProviderCount() > 1 && ctx.model) {
		rightPlain = `(${ctx.model.provider}) ${modelThinking}`;
	}
	const sep = " • ";
	const rightVisible =
		visibleWidth(rightPlain) + visibleWidth(sep) + visibleWidth(BOOST_TEXT);

	let statsLeftW = visibleWidth(statsLeft);
	if (statsLeftW > width) {
		statsLeft = truncateToWidth(statsLeft, width, "...");
		statsLeftW = visibleWidth(statsLeft);
	}
	const minPadding = 2;
	let statsLine: string;
	if (statsLeftW + minPadding + rightVisible <= width) {
		const padding = " ".repeat(width - statsLeftW - rightVisible);
		statsLine =
			theme.fg("dim", statsLeft) +
			padding +
			theme.fg("dim", rightPlain) +
			theme.fg("dim", sep) +
			rainbowStatus(BOOST_TEXT, animPhase);
	} else {
		// Too wide: drop the boost and truncate the plain right side.
		const availableForRight = width - statsLeftW - minPadding;
		const truncatedRight = availableForRight > 0 ? truncateToWidth(rightPlain, availableForRight, "") : "";
		const truncatedRightW = visibleWidth(truncatedRight);
		const padding = " ".repeat(Math.max(0, width - statsLeftW - truncatedRightW));
		statsLine = theme.fg("dim", statsLeft) + padding + theme.fg("dim", truncatedRight);
	}

	const lines = [pwdLine, statsLine];
	const statuses = footerData.getExtensionStatuses();
	if (statuses.size > 0) {
		const joined = Array.from(statuses.entries())
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([, text]) => text)
			.join(" ");
		lines.push(truncateToWidth(joined, width, theme.fg("dim", "...")));
	}
	return lines;
}

export default function (pi: ExtensionAPI) {
	let boostOn = false;

	const refreshFooter = (ctx: ExtensionContext): void => {
		if (IS_SUBAGENT || !ctx.hasUI || ctx.mode !== "tui") {
			stopAnim();
			return;
		}
		if (!boostOn) {
			stopAnim();
			ctx.ui.setFooter(undefined);
			return;
		}
		ctx.ui.setFooter((tui: any, theme: any, footerData: any) => {
			startAnim(tui);
			const unsub =
				typeof footerData.onBranchChange === "function"
					? footerData.onBranchChange(() => tui.requestRender())
					: undefined;
			return {
				dispose: unsub,
				invalidate() {},
				render(width: number) {
					try {
						return renderBoostFooter(theme, footerData, ctx, width);
					} catch {
						return [truncateToWidth(BOOST_TEXT, width)];
					}
				},
			};
		});
	};

	const setBoost = (next: boolean, ctx: ExtensionContext, notify: boolean): void => {
		boostOn = next;
		pi.appendEntry(CUSTOM_TYPE, { on: next });
		refreshFooter(ctx);
		if (notify && ctx.hasUI) {
			ctx.ui.notify(
				next
					? "Token maxxing boost ON — the agent delegates general work to subagents."
					: "Token maxxing boost off — normal single-agent behaviour.",
				"info",
			);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		boostOn = readPersistedBoost(ctx) ?? false;
		refreshFooter(ctx);
	});

	pi.on("session_compact", (_event, ctx) => {
		// Keep the boost across compaction (no re-prompt); re-sync from the
		// persisted entry with the in-memory value as a fallback.
		boostOn = readPersistedBoost(ctx) ?? boostOn;
		refreshFooter(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		boostOn = readPersistedBoost(ctx) ?? false;
		refreshFooter(ctx);
	});

	pi.on("session_shutdown", () => {
		stopAnim();
	});

	// The footer reads model/thinking live, but nudge a re-render on change.
	const nudge = () => {
		if (boostOn) animTui?.requestRender();
	};
	pi.on("model_select", nudge);
	pi.on("thinking_level_select", nudge);

	pi.on("before_agent_start", (event) => {
		if (IS_SUBAGENT || !boostOn) return undefined;
		const prompt = buildTokenMaxxingPrompt();
		const sections = event.systemPromptOptions.sections;
		if (sections[SECTION_NAME] === prompt) return undefined;
		sections[SECTION_NAME] = prompt;
		return undefined;
	});

	const handler = async (args: string, ctx: ExtensionContext) => {
		const arg = (args ?? "").trim().toLowerCase();
		if (!arg) {
			setBoost(!boostOn, ctx, true);
			return;
		}
		if (["on", "enable", "start"].includes(arg)) {
			setBoost(true, ctx, true);
			return;
		}
		if (["off", "disable", "stop"].includes(arg)) {
			setBoost(false, ctx, true);
			return;
		}
		if (["status", "show"].includes(arg)) {
			if (ctx.hasUI) ctx.ui.notify(`Token maxxing boost: ${boostOn ? "ON" : "off"}.`, "info");
			return;
		}
		if (ctx.hasUI) ctx.ui.notify("Usage: /tokenmaxxing [on|off|status]", "warning");
	};

	pi.registerCommand("tokenmaxxing", {
		description: "Toggle the token maxxing boost (delegate to subagents). /tokenmaxxing [on|off|status].",
		handler,
	});
}
