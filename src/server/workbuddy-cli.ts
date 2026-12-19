import { spawn, type ChildProcess } from "node:child_process";

import { inspectWorkBuddyInstallation, inspectWorkBuddyAuthStatus } from "../agent/workbuddy-cli/installation.ts";
import { cliEnv } from "../agent/workbuddy-cli/env.ts";
import type { WorkBuddyCliAuthStatus } from "../core/contracts/workbuddy-cli.ts";
import { configuredExePath } from "../agent/workbuddy-cli/binary.ts";
import { initAuthEnv } from "./keys.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";
import { workbuddyCliEnabled } from "./workbuddy-cli-config.ts";

const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

/** Same-origin browser intent, not user authentication. No CORS grants. */
function allowedCliRequest(request: Request): boolean {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	return request.headers.get("x-learnharness-workbuddy-cli") === "1"
		&& Boolean(origin)
		&& request.headers.get("sec-fetch-site") !== "cross-site"
		&& (supplied === null || supplied === origin);
}

/** The Settings status seam: initialize provenance before any child env is copied. */
export async function workbuddyCliInstallationStatus() {
	initAuthEnv();
	return inspectWorkBuddyInstallation();
}

/** Same-origin browser intent, not user authentication. No CORS grants.
 * Install/version only: never an auth, model-access, quota or billing verdict. */
export async function workbuddyCliInstallationResponse(
	request: Request,
	inspect = workbuddyCliInstallationStatus,
	enabled = workbuddyCliEnabled,
): Promise<Response> {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	if (request.method !== "GET" || !origin
		|| request.headers.get("x-learnharness-workbuddy-cli") !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site"
		|| (supplied !== null && supplied !== origin)) {
		return Response.json({ error: "WorkBuddy CLI checks require a same-origin LearnHarness request." }, { status: 403, headers });
	}
	if (!enabled()) return Response.json({ error: "WorkBuddy CLI is disabled." }, { status: 403, headers });
	return Response.json(await inspect(), { headers });
}

// ─── Read-only auth status + user-triggered login TUI (2026-12-19) ─────────

export type AuthStatusFn = () => WorkBuddyCliAuthStatus;

/** Credential-file inspection only. Never spawns a CLI, never hits the
 *  network, never returns a token. The native exe has no auth-status command. */
export async function workbuddyCliAuthStatusResponse(
	request: Request,
	inspect: AuthStatusFn = inspectWorkBuddyAuthStatus,
	enabled = workbuddyCliEnabled,
): Promise<Response> {
	if (!allowedCliRequest(request)) {
		return Response.json({ error: "CodeBuddy CLI checks require a same-origin LearnHarness request." }, { status: 403, headers: NO_STORE });
	}
	if (!enabled()) {
		return Response.json({ error: "CodeBuddy CLI is disabled." }, { status: 403, headers: NO_STORE });
	}
	return Response.json(await inspect(), { headers: NO_STORE });
}

type LoginDeps = {
	enabled?: () => boolean;
	exePath?: () => string | undefined;
	spawnProcess?: typeof spawn;
	env?: () => NodeJS.ProcessEnv;
};

/** One login at a time. The guard is a best-effort de-dupe for double clicks;
 *  the button is disabled in the UI too. A crashed child clears the slot. */
let activeLogin: { pid: number; at: number } | null = null;
const LOGIN_RESTART_MS = 2 * 60 * 1000;

/** Spawn the native exe with NO args so its interactive login TUI appears.
 *  Only the user's click on the config screen reaches this handler — app
 *  start, settings open and section refresh never do. */
export async function workbuddyCliLoginResponse(request: Request, deps: LoginDeps = {}): Promise<Response> {
	if (request.method !== "POST" || !allowedCliRequest(request)) {
		return Response.json({ error: "CodeBuddy CLI login requires a same-origin LearnHarness request." }, { status: 403, headers: NO_STORE });
	}
	const enabled = deps.enabled ?? workbuddyCliEnabled;
	if (!enabled()) {
		return Response.json({ error: "CodeBuddy CLI is disabled." }, { status: 403, headers: NO_STORE });
	}
	const exePath = (deps.exePath ?? configuredExePath)();
	if (!exePath) {
		return Response.json({ error: "Configure the CLI EXE path first." }, { status: 409, headers: NO_STORE });
	}
	if (activeLogin && Date.now() - activeLogin.at < LOGIN_RESTART_MS) {
		return Response.json({ started: false, pid: activeLogin.pid, reason: "already-running" }, { headers: NO_STORE });
	}

	initAuthEnv(); // provenance first: cliEnv() strips key-store secret gaps
	const spawnProcess = deps.spawnProcess ?? spawn;
	try {
		const child: ChildProcess = spawnProcess(exePath, [], {
			env: (deps.env ?? cliEnv)(),
			detached: true,
			windowsHide: false,
			stdio: "ignore",
		});
		const pid = child.pid ?? -1;
		activeLogin = { pid, at: Date.now() };
		child.once("exit", () => { if (activeLogin?.pid === pid) activeLogin = null; });
		return Response.json({ started: true, pid }, { headers: NO_STORE });
	} catch {
		return Response.json({ error: "Unable to start the CodeBuddy CLI login window." }, { status: 500, headers: NO_STORE });
	}
}
