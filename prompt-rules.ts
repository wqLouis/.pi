/**
 * Prompt rules — small standing instructions appended to the system prompt.
 *
 * The rules are added as custom guideline bullets in the prompt's <rules>
 * section through before_agent_start + systemPromptOptions, so pi's section
 * machinery (and the prompt cache) keep working.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const RULES = [
	"Prefer rg (ripgrep) over grep when searching file contents: it is faster, recursive by default, and respects .gitignore.",
];

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", (event) => {
		const guidelines = event.systemPromptOptions.promptGuidelines;
		for (const rule of RULES) {
			if (!guidelines.includes(rule)) guidelines.push(rule);
		}
		return undefined;
	});
}
