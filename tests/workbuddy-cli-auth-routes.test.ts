/** Auth-status + login HTTP seams (2026-12-19). Same-origin only, read-only
 *  status, and a user-triggered detached TUI spawn with isolated credentials. */
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import type { ChildProcess, spawn } from "node:child_process";

import { workbuddyCliAuthStatusResponse, workbuddyCliLoginResponse } from "../src/server/workbuddy-cli.ts";
import { cliEnv } from "../src/agent/workbuddy-cli/env.ts";

const URL = "http://localhost:3000/api/workbuddy-cli/auth-status";
function req(method = "GET", headers: Record<string, string> = {}) {
	return new Request(URL, { method, headers: { "x-learnharness-workbuddy-cli": "1", ...headers } });
}
const fakeChild = (pid: number, onExit?: () => void): ChildProcess => ({
	pid,
	once: (event: string, cb: () => void) => { if (event === "exit") onExit ??= cb; },
} as unknown as ChildProcess);
const EXE = "C:\\cli\\codebuddy.exe";

// ── auth-status ─────────────────────────────────────────────────────────────

test("auth-status rejects unsafe same-origin intent and never inspects", async () => {
	let inspected = 0;
	for (const headers of [
		{ "x-learnharness-workbuddy-cli": "" },
		{ origin: "https://attacker.invalid" },
		{ "sec-fetch-site": "cross-site" },
	] as Record<string, string>[]) {
		const response = await workbuddyCliAuthStatusResponse(
			req("GET", headers),
			() => { inspected++; return { state: "logged-in" }; },
			() => true,
		);
		assert.equal(response.status, 403);
	}
	assert.equal(inspected, 0);
});

test("auth-status never inspects when the provider is disabled", async () => {
	let inspected = 0;
	const response = await workbuddyCliAuthStatusResponse(
		req(), () => { inspected++; return { state: "logged-in" }; }, () => false,
	);
	assert.equal(response.status, 403);
	assert.equal(inspected, 0);
});

test("auth-status returns the inspected state with no-store headers", async () => {
	const value = { state: "logged-in" as const, account: { nickname: "张三" } };
	const response = await workbuddyCliAuthStatusResponse(req(), () => value, () => true);
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), value);
	assert.equal(response.headers.get("cache-control"), "no-store");
	assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

// ── login ───────────────────────────────────────────────────────────────────

test("login rejects GET / cross-site / missing intent without spawning", async () => {
	let spawns = 0;
	const fake = (() => { spawns++; return fakeChild(1); }) as unknown as typeof spawn;
	for (const [method, headers] of [
		["GET", {}],
		["POST", { origin: "https://attacker.invalid" }],
		["POST", { "x-learnharness-workbuddy-cli": "" }],
	] as [string, Record<string, string>][]) {
		const response = await workbuddyCliLoginResponse(req(method, headers), {
			enabled: () => true, exePath: () => EXE, spawnProcess: fake,
		});
		assert.equal(response.status, 403);
	}
	assert.equal(spawns, 0);
});

test("login requires a configured EXE path", async () => {
	const response = await workbuddyCliLoginResponse(req("POST"), { enabled: () => true, exePath: () => undefined });
	assert.equal(response.status, 409);
});

test("login spawns the pinned exe with no args and an isolated env", async () => {
	let captured: { cmd: string; args: string[]; opts: Record<string, unknown> } | undefined;
	const fake = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
		captured = { cmd, args, opts };
		return fakeChild(4242);
	}) as unknown as typeof spawn;
	const response = await workbuddyCliLoginResponse(req("POST"), {
		enabled: () => true,
		exePath: () => EXE,
		spawnProcess: fake,
		env: () => cliEnv({ NODE_ENV: "test", LH_CLI_CONFIG_DIR: "/cfg" }),
	});
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { started: true, pid: 4242 });
	assert.equal(captured!.cmd, EXE);
	assert.deepEqual(captured!.args, []);
	assert.equal(captured!.opts.detached, true);
	assert.equal(captured!.opts.windowsHide, false);
	assert.equal(captured!.opts.stdio, "ignore");
	assert.equal((captured!.opts.env as Record<string, string>).CODEBUDDY_CONFIG_DIR, path.resolve("/cfg"));
});

test("a second login click is deduped while the first TUI is active", async () => {
	let spawns = 0;
	const fake = (() => { spawns++; return fakeChild(9999); }) as unknown as typeof spawn;
	const response = await workbuddyCliLoginResponse(req("POST"), {
		enabled: () => true, exePath: () => EXE, spawnProcess: fake,
	});
	assert.deepEqual(await response.json(), { started: false, pid: 4242, reason: "already-running" });
	assert.equal(spawns, 0);
});
