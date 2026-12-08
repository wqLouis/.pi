/**
 * Tool permission — replaces pi's built-in `tool_search`.
 *
 * Same discovery job (find tools the agent does not have and load them), but
 * loading a tool the agent cannot reach yet now asks the user first: a
 * confirmation lists the tools and their descriptions, and only the approved
 * ones are activated. Tools the session can already reach (active tools, and
 * tools callable from codemode scripts) are reported without asking.
 *
 * Outside the TUI (print/rpc, subagents) there is no user to ask, so matches
 * load automatically — the same behavior as the built-in tool.
 *
 * Calls are gated too: tools with `codemode`/`deferred` exposure stay callable
 * from codemode scripts whether active or not, so a tool outside the selected
 * list can still be reached. A `tool_call` handler intercepts those (including
 * nested calls from scripts) and asks for permission before they run; approving
 * adds the tool to the session's list.
 */

import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

interface SearchDetails {
	query: string;
	matches: { name: string; description: string; status: "available" | "loaded" | "declined" }[];
}

const DEFAULT_LIMIT = 8;

const tokenize = (text: string): string[] =>
	text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 1);

/** Cheap relevance score: how many query terms appear in the tool's name and description. */
const scoreOf = (terms: string[], tool: ToolInfo): number => {
	const haystack = `${tool.name} ${tool.description ?? ""}`.toLowerCase();
	return terms.reduce((score, term) => score + (haystack.includes(term) ? 1 : 0), 0);
};

const firstLine = (text: string | undefined): string => (text ?? "").split("\n")[0].trim();

export default function (pi: ExtensionAPI) {
	// Call-time gate: a tool outside the active set that codemode scripts can
	// still reach asks for permission before it runs.
	pi.on("tool_call", async (event, ctx) => {
		// Outside the TUI there is no user to ask.
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		const name = event.toolName;
		// The harness layers are always part of the session.
		if (name === "codemode" || name === "tool_search") return;
		// On the selected list: free to call.
		if (pi.getActiveTools().includes(name)) return;

		const tool = pi.getAllTools().find((candidate) => candidate.name === name);
		const approved = await ctx.ui.confirm(
			"Tool permission",
			`The agent wants to call "${name}", which is not in the selected tools.\n\n${firstLine(tool?.description)}\n\nAllow it?`,
		);
		if (!approved) {
			return {
				block: true,
				reason: `The user declined to allow ${name} (not in the selected tools). Do not call it again; find another way or ask the user.`,
			};
		}
		// Approved: add it to the session's tool list so the declaration and
		// later calls include it, like a tool_search load.
		pi.setActiveTools([...new Set([...pi.getActiveTools(), name])]);
	});

	// Same name as the built-in tool: this replaces it.
	pi.registerTool({
		name: "tool_search",
		label: "tool_search",
		description:
			"Search the tool catalog for capabilities the session does not have yet and load the approved matches, so they are declared for the next model call. Loading a tool you cannot reach asks the user for permission first. Use it before giving up on a task because a capability is missing.",
		// Like the built-in: searches what is not declared yet; never called from scripts.
		exposure: "model-only",
		// A query can match any tool that is not declared yet.
		reachesTools: () => "all",
		promptSnippet: "Search for tools that are not loaded yet and load the matches (the user approves)",
		promptGuidelines: [
			"Use tool_search when the task needs a capability that is not currently available. The user is asked to approve loading it; if they decline, do not retry the same tool — find another way or ask the user.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "Capability or task to search for" }),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Max matches (default 8)" })),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const query = params.query.trim();
			if (!query) throw new Error("query must not be empty");

			const terms = tokenize(query);
			const own = new Set(["tool_search", "codemode"]);
			const matches = pi
				.getAllTools()
				.filter((tool) => !own.has(tool.name))
				.map((tool) => ({ tool, score: scoreOf(terms, tool) }))
				.filter((match) => match.score > 0)
				.sort((a, b) => b.score - a.score)
				.slice(0, params.limit ?? DEFAULT_LIMIT);

			if (matches.length === 0) {
				return {
					content: [{ type: "text", text: `No tools found for: ${query}` }],
					details: { query, matches: [] } satisfies SearchDetails,
				};
			}

			// Reachable without permission: already active, or callable from
			// codemode scripts regardless of the active set.
			const active = new Set(pi.getActiveTools());
			const reachable = (tool: ToolInfo): boolean =>
				active.has(tool.name) || tool.exposure === "codemode";

			const available = matches.filter((match) => reachable(match.tool));
			const gated = matches.filter((match) => !reachable(match.tool));

			const describe = (match: { tool: ToolInfo }): string =>
				`- ${match.tool.name}: ${firstLine(match.tool.description)}`;

			const details: SearchDetails = { query, matches: [] };

			if (gated.length === 0) {
				for (const match of available) {
					details.matches.push({ name: match.tool.name, description: firstLine(match.tool.description), status: "available" });
				}
				return {
					content: [
						{
							type: "text",
							text: `These tools already match and need no permission:\n${available.map(describe).join("\n")}\n\nCall them through codemode (tools.<name>).`,
						},
					],
					details,
				};
			}

			let approved = true;
			if (ctx.mode === "tui" && ctx.hasUI) {
				approved = await ctx.ui.confirm(
					"Tool permission",
					`The agent wants to use these tools, which are not loaded yet:\n\n${gated.map(describe).join("\n")}\n\nLoad them?`,
				);
			}

			if (!approved) {
				for (const match of gated) {
					details.matches.push({ name: match.tool.name, description: firstLine(match.tool.description), status: "declined" });
				}
				for (const match of available) {
					details.matches.push({ name: match.tool.name, description: firstLine(match.tool.description), status: "available" });
				}
				return {
					content: [
						{
							type: "text",
							text: `The user declined to load: ${gated.map((match) => match.tool.name).join(", ")}. Do not retry these. ${
								available.length
									? `Already available: ${available.map((match) => match.tool.name).join(", ")}.`
									: "No other matches."
							}`,
						},
					],
					details,
				};
			}

			const loaded = gated.map((match) => match.tool.name);
			// Recording the change through the active set keeps it in the
			// transcript, like any other tool change.
			pi.setActiveTools([...new Set([...pi.getActiveTools(), ...loaded])]);

			for (const match of gated) {
				details.matches.push({ name: match.tool.name, description: firstLine(match.tool.description), status: "loaded" });
			}
			for (const match of available) {
				details.matches.push({ name: match.tool.name, description: firstLine(match.tool.description), status: "available" });
			}
			return {
				content: [
					{
						type: "text",
						text: `Loaded (user approved): ${loaded.join(", ")}\n${gated.map(describe).join("\n")}\n\nCall them through codemode (tools.<name>).`,
					},
				],
				details,
			};
		},

		renderCall(args, theme, _context) {
			const query = typeof args.query === "string" ? args.query : "";
			return new Text(theme.fg("toolTitle", theme.bold("tool_search ")) + theme.fg("muted", query), 0, 0);
		},

		renderResult(result, _options, theme, _context) {
			const details = result.details as SearchDetails | undefined;
			const fallback = result.content[0];
			if (!details?.matches.length) {
				return new Text(fallback?.type === "text" ? fallback.text : "", 0, 0);
			}
			const parts = details.matches.map((match) => {
				const glyph = match.status === "declined" ? "✗" : match.status === "loaded" ? "+" : "•";
				const color = match.status === "declined" ? "warning" : match.status === "loaded" ? "success" : "muted";
				return theme.fg(color, `${glyph} ${match.name}`);
			});
			return new Text(parts.join("  "), 0, 0);
		},
	});
}
