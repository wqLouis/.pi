/**
 * Prompt rules — keep the system prompt's `<rules>` section lean.
 *
 * Both levers run in `before_agent_start` through the mutable
 * `systemPromptOptions`, so pi's section machinery (and the prompt cache)
 * keep working:
 *
 * - `STRIP_GUIDELINES`: built-in tool guideline bullets removed from
 *   `<rules>` (currently: the bash tool's PI_* hint and the codemode
 *   batching line — the latter is already covered by the `<codemode>`
 *   section from codemode-default).
 * - `RULES`: small standing instructions appended to `<rules>`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Built-in tool guideline bullets stripped from the `<rules>` section. */
const STRIP_GUIDELINES = [
	"You can inspect PI_* environment variables for current model and session details.",
	"Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.",
];

/** Standing rules appended to the `<rules>` section (currently none). */
const RULES: string[] = [];

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", (event) => {
		const options = event.systemPromptOptions;
		for (const guidelines of Object.values(options.toolGuidelines ?? {})) {
			for (const bullet of STRIP_GUIDELINES) {
				const index = guidelines.indexOf(bullet);
				if (index >= 0) guidelines.splice(index, 1);
			}
		}
		for (const rule of RULES) {
			if (!options.promptGuidelines.includes(rule)) options.promptGuidelines.push(rule);
		}
		return undefined;
	});
}
