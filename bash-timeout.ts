/**
 * Bash timeout — commands can't hang the agent forever.
 *
 * Enforcement only: every `bash` call without an explicit timeout gets the
 * default (10s, override with PI_BASH_DEFAULT_TIMEOUT). No system-prompt
 * guidance is injected — the harness applies the timeout silently.
 */

import process from "node:process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_TIMEOUT_SECONDS = Number(process.env.PI_BASH_DEFAULT_TIMEOUT ?? "10");

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", (event) => {
		if (event.toolName !== "bash") return;
		event.input.timeout = event.input.timeout ?? DEFAULT_TIMEOUT_SECONDS;
	});
}
