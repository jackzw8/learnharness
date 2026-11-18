/**
 * WorkBuddy CLI launcher gating (src/agent/workbuddy-cli/launch.ts).
 * Offline: inject seams; assert version gating and no-shell spawning.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { CliBinary } from "../src/agent/workbuddy-cli/binary.ts";
import { WorkBuddyLaunchError, createWorkBuddyLauncher } from "../src/agent/workbuddy-cli/launch.ts";

const BINARY: CliBinary = { command: "/usr/bin/codebuddy", prefixArgs: [], label: "codebuddy" };
const SCRIPT: CliBinary = { command: "/usr/bin/node", prefixArgs: ["/opt/cli/codebuddy"], label: "desktop" };

type SpawnCall = { command: string; args: string[]; opts: Record<string, unknown> };

function makeSpawn(call: SpawnCall) {
	return ((command: string, args: string[], opts: Record<string, unknown>) => {
		call.command = command; call.args = args; call.opts = opts;
		return { fake: "child" };
	}) as never;
}

async function shouldReject(run: ReturnType<typeof createWorkBuddyLauncher>, match: RegExp) {
	try {
		await run(["-p"], { cwd: "/tmp", env: process.env });
		assert.fail("expected rejection");
	} catch (error) {
		assert.match(String(error), match);
	}
}

test("returns null when the CLI is not found", async () => {
	const run = createWorkBuddyLauncher({ findBinary: () => null });
	assert.equal(await run(["-p"], { cwd: "/tmp", env: process.env }), null);
});

test("refuses an older CLI with an actionable message", async () => {
	const run = createWorkBuddyLauncher({ findBinary: () => BINARY, readVersion: async () => "2.175.0" });
	await shouldReject(run, /requires an update/);
});

test("refuses an unverifiable CLI", async () => {
	const run = createWorkBuddyLauncher({ findBinary: () => BINARY, readVersion: async () => "unknown" });
	await shouldReject(run, /version could not be checked/);
});

test("pre-aborted requests never spawn", async () => {
	const signal = new AbortController();
	signal.abort();
	const run = createWorkBuddyLauncher({ findBinary: () => BINARY, readVersion: async () => "2.176.0" });
	try {
		await run(["-p"], { cwd: "/tmp", env: process.env, signal: signal.signal });
		assert.fail("expected rejection");
	} catch (error) {
		assert.match(String(error), /aborted/);
	}
});

test("spawns directly with no shell for a native entry", async () => {
	const call: SpawnCall = { command: "", args: [], opts: {} };
	const run = createWorkBuddyLauncher({
		findBinary: () => BINARY,
		readVersion: async () => "2.176.0",
		spawnProcess: makeSpawn(call),
	});
	await run(["-p", "--model", "hy4std"], { cwd: "/tmp", env: { ...process.env, A: "1" } });
	assert.equal(call.command, "/usr/bin/codebuddy");
	assert.deepEqual(call.args, ["-p", "--model", "hy4std"]);
	assert.equal((call.opts as { shell?: unknown }).shell, undefined);
});

test("prepends the script for a desktop node-script entry", async () => {
	const call: SpawnCall = { command: "", args: [], opts: {} };
	const run = createWorkBuddyLauncher({
		findBinary: () => SCRIPT,
		readVersion: async () => "2.176.0",
		spawnProcess: makeSpawn(call),
	});
	await run(["--version"], { cwd: "/tmp", env: process.env });
	assert.equal(call.command, "/usr/bin/node");
	assert.deepEqual(call.args, ["/opt/cli/codebuddy", "--version"]);
});
