

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const getArg = (name) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
};
const port = Number(getArg("--port") ?? "0");
const token = getArg("--token") ?? "";
const statePath = getArg("--state") ?? path.join(process.env.HOME ?? ".", ".pi", "agent", "browser", "daemon.json");
/**
 * The pi process that owns this daemon. When it goes away (pi quit, or the
 * session was replaced), the browser is closed and the daemon exits, so no
 * chromium is left running. The main pi process is passed in, not the direct
 * parent, so a finished subagent turn does not kill the main agent's browser.
 */
const ownerPid = Number(getArg("--owner-pid") ?? process.env.PI_MAIN_PID ?? process.ppid);
const OWNER_CHECK_INTERVAL_MS = 4000;
/** Start with a visible window instead of headless (the /mode route can switch later). */
let headless = !args.includes("--headed");


const sessions = new Map();
/** In-flight chromium launches per session, so concurrent calls share one. */
/** Per-session promise chains: one agent's getPage calls never interleave. */
const chains = new Map();
let pw = null;

async function getPlaywright() {
	if (pw) return pw;


	const explicitImport = process.env.PI_BROWSER_IMPORT;
	const specs = explicitImport ? [explicitImport] : ["playwright", "playwright-core"];
	let lastErr;
	for (const spec of specs) {
		try {
			const mod = await import(spec.startsWith("/") ? pathToFileURL(spec).href : spec);
			const m = mod.default ?? mod;
			if (m?.chromium) {
				pw = m;
				return pw;
			}
			lastErr = new Error(`playwright module at "${spec}" has no chromium export`);
		} catch (e) {
			lastErr = e;
		}
	}
	throw lastErr ?? new Error("playwright not found");
}

/** Run fn after every earlier fn queued for this session (failures included). */
function serialize(session, fn) {
	const tail = chains.get(session) ?? Promise.resolve();
	const next = tail.then(fn, fn);
	chains.set(session, next.then(() => {}, () => {}));
	return next;
}

/**
 * One browser per agent session, never two: getPage calls for a session are
 * serialized, so the first caller launches and the rest reuse it. Without
 * this, two simultaneous requests for a fresh session would each spawn a
 * chromium and orphan one.
 */
async function getPage(session) {
	return serialize(session, async () => {
		let s = sessions.get(session);
		if (s && s.page && !s.page.isClosed()) return s.page;
		if (!s || !s.browser || !s.browser.isConnected()) {
			const module = await getPlaywright();
			const browser = await module.chromium.launch({ headless });
			const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
			s = { browser, context, page: null };
			sessions.set(session, s);
		}
		if (!s.page || s.page.isClosed()) s.page = await s.context.newPage();
		s.page.setDefaultTimeout(15000);
		return s.page;
	});
}

async function closeSession(session) {
	const s = sessions.get(session);
	if (s) {
		try {
			await s.browser.close();
		} catch {

		}
		sessions.delete(session);
	}
}

const readBody = (req) =>
	new Promise((resolve, reject) => {
		let data = "";
		req.on("data", (chunk) => {
			data += chunk;
			if (data.length > 5e6) {
				reject(new Error("request body too large"));
				req.destroy();
			}
		});
		req.on("end", () => resolve(data));
		req.on("error", reject);
	});

const MAX_EVAL_RESULT_CHARS = 20_000;

const send = (res, code, obj) => {
	res.writeHead(code, { "content-type": "application/json" });
	res.end(JSON.stringify(obj));
};

const server = http.createServer(async (req, res) => {
	if (req.headers["x-browser-token"] !== token) {
		return send(res, 401, { error: "unauthorized" });
	}
	let body = {};
	try {
		body = JSON.parse((await readBody(req)) || "{}");
	} catch {
		return send(res, 400, { error: "bad json body" });
	}
	const route = (req.url ?? "/").split("?")[0];
	const session = typeof body.session === "string" && body.session ? body.session : "main";

	try {
		switch (route) {
			case "/status": {
				const info = { ok: true, mode: headless ? "headless" : "headed", sessions: [...sessions.keys()] };
				const s = sessions.get(session);
				if (s && s.page && !s.page.isClosed()) {
					try {
						info.url = s.page.url();
						info.title = await s.page.title();
					} catch {

					}
				}
				return send(res, 200, info);
			}
			case "/open": {
				if (!body.url) return send(res, 400, { error: "url required" });
				const page = await getPage(session);
				await page.goto(String(body.url), { waitUntil: "domcontentloaded", timeout: 30000 });
				return send(res, 200, { ok: true, url: page.url(), title: await page.title() });
			}
			case "/eval": {
				if (typeof body.script !== "string") return send(res, 400, { error: "script required" });
				const page = await getPage(session);
				const result = await page.evaluate(body.script);
				const text = typeof result === "string" ? result : JSON.stringify(result ?? null);
				return send(res, 200, { ok: true, result: text.slice(0, MAX_EVAL_RESULT_CHARS) });
			}
			case "/mode": {
				if (body.mode !== "headed" && body.mode !== "headless") {
					return send(res, 400, { error: "mode must be 'headed' or 'headless'" });
				}
				const next = body.mode === "headless";
				if (next !== headless) {
					headless = next;
					// Restart every open browser so the new display mode takes effect.
					for (const key of [...sessions.keys()]) await closeSession(key);
				}
				return send(res, 200, { ok: true, mode: headless ? "headless" : "headed" });
			}
			case "/close":
				await closeSession(session);
				return send(res, 200, { ok: true });
			default:
				return send(res, 404, { error: `unknown route ${route}` });
		}
	} catch (e) {
		return send(res, 500, {
			error: e instanceof Error ? e.message : String(e),
			hint: "If this mentions playwright: install it with `bun add -g playwright && playwright install chromium`.",
		});
	}
});

server.listen(port, "127.0.0.1", () => {
	const addr = server.address();
	const actualPort = typeof addr === "object" && addr ? addr.port : port;
	fs.writeFileSync(statePath, JSON.stringify({ port: actualPort, token, pid: process.pid, startedAt: Date.now() }));
	process.stdout.write(`browser daemon ready on 127.0.0.1:${actualPort}\n`);
});

/** Close every browser and remove the state file. */
async function shutdown() {
	for (const s of sessions.values()) {
		try {
			await s.browser.close();
		} catch {

		}
	}
	sessions.clear();
	try {
		fs.rmSync(statePath, { force: true });
	} catch {

	}
	process.exit(0);
}

process.on("SIGTERM", () => {
	void shutdown();
});
process.on("SIGINT", () => {
	void shutdown();
});

/**
 * Stop when the owning pi process is gone. A hard kill of pi never runs its
 * shutdown hooks, so the daemon watches the owner itself.
 */
function ownerIsAlive() {
	if (!Number.isFinite(ownerPid) || ownerPid <= 0) return true;
	try {
		process.kill(ownerPid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to someone else.
		return error?.code === "EPERM";
	}
}

const ownerTimer = setInterval(() => {
	if (!ownerIsAlive()) {
		clearInterval(ownerTimer);
		void shutdown();
	}
}, OWNER_CHECK_INTERVAL_MS);
ownerTimer.unref?.();
