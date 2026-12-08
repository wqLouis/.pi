/**
 * The `/subagent` command: opens the subagent view by default, or the settings
 * panel with `/subagent config`. Lifecycle operations (spawn/forget/scope)
 * are agent-only, via the subagent tool.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatToolList, loadConfig, parseToolList, saveConfig } from "./config.ts";
import { isThinkingLevel } from "./models.ts";
import { showSubagentConfigUi } from "./ui/config-panel.ts";
import { initialSubagentToolUnits, listSubagentToolUnits } from "./tool-options.ts";
import { ToolUnitChecklist, toolsOfUnits } from "./tool-groups.ts";
import { showSubagentView } from "./ui/subagent-view.ts";

const CONFIG_USAGE =
	"Usage: /subagent config [maxSubagents <n|0> | autoResume yes|no | maxAutoResumes <n> | allowTmp yes|no | thinkingLevel <level|default> | tools <names|all|reset>] — no args opens the settings panel. A limit of 0 disables spawning.";

export function registerSubagentCommand(pi: ExtensionAPI): void {
	pi.registerCommand("subagent", {
		description:
			"Subagents: /subagent opens the live view (or /subagent <name>); /subagent config opens the settings panel. Agents delegate work via the subagent tool.",
		handler: async (args, ctx) => {
			const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const first = parts[0];

			if (first === "config") {
				const cfg = loadConfig();
				const key = parts[1];
				if (key === "maxSubagents" || key === "maxAutoResumes") {
					const val = Number(parts[2]);
					if (!Number.isFinite(val) || val < 0) {
						ctx.ui.notify(`Usage: /subagent config ${key} <non-negative integer>`, "info");
						return;
					}
					cfg[key] = Math.floor(val);
					saveConfig(cfg);
					ctx.ui.notify(
						key === "maxAutoResumes" || cfg[key] > 0
							? `${key} set to ${cfg[key]}.`
							: `${key} set to 0 — that subagent pool is disabled.`,
						"info",
					);
					return;
				}
				if (key === "allowTmp" || key === "autoResume") {
					const v = parts[2]?.toLowerCase();
					if (v !== "yes" && v !== "no") {
						ctx.ui.notify(`Usage: /subagent config ${key} yes|no`, "info");
						return;
					}
					cfg[key] = v === "yes";
					saveConfig(cfg);
					ctx.ui.notify(`${key} set to ${cfg[key] ? "yes" : "no"}.`, "info");
					return;
				}
				if (key === "thinkingLevel") {
					const v = parts[2]?.toLowerCase();
					if (v === "default") {
						cfg.thinkingLevel = undefined;
						saveConfig(cfg);
						ctx.ui.notify("Thinking level reset to the model default.", "info");
						return;
					}
					if (!isThinkingLevel(v)) {
						ctx.ui.notify("Usage: /subagent config thinkingLevel off|minimal|low|medium|high|xhigh|max|default", "info");
						return;
					}
					cfg.thinkingLevel = v;
					saveConfig(cfg);
					ctx.ui.notify(`Thinking level set to ${v}.`, "info");
					return;
				}
				if (key === "tools") {
					const value = parts.slice(2).join(" ").trim();
					const units = listSubagentToolUnits(pi);
					if (!value) {
						if (ctx.mode !== "tui") {
							ctx.ui.notify(
								`Subagent tools: ${cfg.tools ?? "(inherit child defaults)"}. Use /subagent config tools <names|all|reset>.`,
								"info",
							);
							return;
						}
						await ctx.ui.custom<void>((_tui, theme, _kb, done) =>
							new ToolUnitChecklist({
								title: "Subagent tools",
								theme,
								units,
								selected: initialSubagentToolUnits(pi, cfg.tools, units),
								onDone: (picked) => {
									if (picked !== undefined) {
										cfg.tools = formatToolList(toolsOfUnits(units, picked));
										saveConfig(cfg);
										ctx.ui.notify(
											cfg.tools
												? `Subagent tools set to: ${cfg.tools}.`
												: "Subagent tools reset to child defaults.",
											"info",
										);
									}
									done(undefined);
								},
							}),
						);
						return;
					}
					if (["reset", "default", "clear"].includes(value.toLowerCase())) {
						cfg.tools = undefined;
						saveConfig(cfg);
						ctx.ui.notify("Subagent tools reset to child defaults.", "info");
						return;
					}
					const preset = value.toLowerCase();
					const known = new Set(units.flatMap((unit) => unit.tools));
					let names: string[];
					if (preset === "all") {
						names = units.flatMap((unit) => unit.tools);
					} else {
						const wanted = parseToolList(value).map((name) => name.toLowerCase());
						const matches = (part: string, unit: (typeof units)[number]) =>
							unit.label.toLowerCase() === part ||
							unit.id.toLowerCase() === part ||
							unit.tools.some((tool) => tool.toLowerCase() === part);
						const matched = units.filter((unit) => wanted.some((part) => matches(part, unit)));
						const unknown = wanted.filter((part) => !units.some((unit) => matches(part, unit)));
						if (unknown.length > 0) {
							ctx.ui.notify(`Unknown tools or extensions: ${unknown.join(", ")}`, "warning");
							return;
						}
						names = toolsOfUnits(matched, matched.map((unit) => unit.id));
					}
					cfg.tools = formatToolList(names.filter((name) => known.has(name)));
					saveConfig(cfg);
					ctx.ui.notify(
						cfg.tools ? `Subagent tools set to: ${cfg.tools}.` : "Subagent tools reset to child defaults.",
						"info",
					);
					return;
				}
				if (key) {
					ctx.ui.notify(CONFIG_USAGE, "info");
					return;
				}
				await showSubagentConfigUi(pi, ctx);
				return;
			}

			// Everything else opens the view: no args shows the picker (or the most
			// recent subagent), and a bare name opens that subagent directly.
			await showSubagentView(ctx, !first || first === "view" ? parts[1] : first);
		},
	});
}
