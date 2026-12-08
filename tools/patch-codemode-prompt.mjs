#!/usr/bin/env node
/**
 * Patch the installed pi package so the provider prompt-cache key can be
 * overridden with PI_PROMPT_CACHE_KEY.
 *
 * pi derives the cache key from the session id, and every subagent has its own
 * session, so each child would land in its own cache slot even though a batch
 * shares the same prompt prefix. This patch lets the parent override the key
 * (PI_PROMPT_CACHE_KEY), so a batch of subagents reuses one cached prefix.
 *
 * The patch is idempotent, so it can be re-run after a pi update:
 *
 *     node tools/patch-codemode-prompt.mjs [package-dir]
 *     node tools/patch-codemode-prompt.mjs --revert
 *
 * Without an argument the package is found through the `pi` binary on PATH.
 *
 * (An earlier revision of this script also patched the codemode tool prompt to
 * prefer codemode over single tool calls. That is obsolete: with
 * `codemode.mode: "only"` the model has no direct tool calls at all.)
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const OLD_CACHE_KEY = "clampOpenAIPromptCacheKey(options?.sessionId)";
const NEW_CACHE_KEY = "clampOpenAIPromptCacheKey(process.env.PI_PROMPT_CACHE_KEY ?? options?.sessionId)";

/** The package root of the installed pi, from the `pi` binary on PATH. */
function findPackageDir(explicit) {
	if (explicit) return resolve(explicit);
	try {
		const binary = execFileSync("sh", ["-lc", "command -v pi"], { encoding: "utf-8" }).trim();
		if (binary) {
			// The binary is usually a symlink into the package: <pkg>/dist/bundle/cli.js -> <pkg>
			const real = realpathSync(binary);
			return resolve(dirname(real), "..", "..");
		}
	} catch {
		// Fall through to the default install location.
	}
	const fallback = join(
		homedir(),
		".bun/install/global/node_modules/@earendil-works/pi-coding-agent",
	);
	return fallback;
}

/** The pi-ai package: a sibling of pi, or nested inside it. */
function findPiAiDirs(piRoot) {
	const candidates = [
		join(piRoot, "node_modules", "@earendil-works", "pi-ai"),
		join(dirname(piRoot), "pi-ai"),
	];
	return candidates.filter((dir) => {
		try {
			return statSync(dir).isDirectory();
		} catch {
			return false;
		}
	});
}

/** Every JS file under the package root that could carry the cache-key call. */
function candidateFiles(root) {
	const files = [];
	const walk = (dir) => {
		let entries;
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(dir, entry);
			let stats;
			try {
				stats = statSync(path);
			} catch {
				continue;
			}
			if (stats.isDirectory()) {
				walk(path);
				continue;
			}
			if (!/\.(js|mjs|cjs)$/.test(entry)) continue;
			if (/\.map$/.test(entry)) continue;
			files.push(path);
		}
	};
	walk(join(root, "dist"));
	return files;
}

function main() {
	const revert = process.argv.includes("--revert");
	const root = findPackageDir(process.argv.slice(2).find((arg) => !arg.startsWith("--")));
	let patched = 0;
	let already = 0;

	const roots = [root, ...findPiAiDirs(root)];
	for (const file of roots.flatMap((dir) => candidateFiles(dir))) {
		let content;
		try {
			content = readFileSync(file, "utf-8");
		} catch {
			continue;
		}
		if (!content.includes(OLD_CACHE_KEY) && !content.includes(NEW_CACHE_KEY)) continue;

		const next = revert
			? content.split(NEW_CACHE_KEY).join(OLD_CACHE_KEY)
			: content.includes(NEW_CACHE_KEY)
				? content
				: content.split(OLD_CACHE_KEY).join(NEW_CACHE_KEY);
		if (next === content) {
			already++;
			continue;
		}
		writeFileSync(file, next);
		patched++;
		console.log(`${revert ? "reverted" : "patched"} ${file}`);
	}

	if (patched === 0) {
		console.log(already > 0 ? "already in desired state" : `no cache-key call found under ${root}`);
		return;
	}
	console.log(`done (${patched} file(s)). Run /reload in pi to pick it up.`);
}

main();
