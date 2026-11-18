/**
 * WorkBuddy CLI --version probe (src/agent/workbuddy-cli/installation.ts).
 * Only installation/version is ever reported; no auth/quota/billing verdict.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { CliBinary } from "../src/agent/workbuddy-cli/binary.ts";
import { inspectWorkBuddyInstallation, readWorkBuddyVersion } from "../src/agent/workbuddy-cli/installation.ts";

const DIRECT: CliBinary = { command: "/usr/bin/codebuddy", prefixArgs: [], label: "codebuddy" };
const SCRIPT: CliBinary = { command: "/usr/bin/node", prefixArgs: ["/opt/cli/codebuddy"], label: "desktop" };

test("reports not-found when no binary", async () => {
	const status = await inspectWorkBuddyInstallation(() => null, async () => "2.176.0");
	assert.deepEqual(status, { state: "not-found", version: null, minimumVersion: "2.176.0" });
});

test("reports meets-minimum for the verified 2.176.0", async () => {
	const status = await inspectWorkBuddyInstallation(() => DIRECT, async () => "2.176.0\n");
	assert.deepEqual(status, { state: "meets-minimum", version: "2.176.0", minimumVersion: "2.176.0" });
});

test("reports meets-minimum for a newer version", async () => {
	const status = await inspectWorkBuddyInstallation(() => DIRECT, async () => "3.0.0\n");
	assert.equal(status.state, "meets-minimum");
	assert.equal(status.version, "3.0.0");
});

test("reports update-required for an older version", async () => {
	const status = await inspectWorkBuddyInstallation(() => DIRECT, async () => "2.175.0\n");
	assert.equal(status.state, "update-required");
});

test("reports version-unchecked for unparseable output (no auth/quota leaked)", async () => {
	for (const output of ["Authentication required", "", "2.176.0 extra", "not-a-version", "2.176"]) {
		const status = await inspectWorkBuddyInstallation(() => DIRECT, async () => output);
		assert.equal(status.state, "version-unchecked");
		assert.equal(status.version, null);
	}
});

test("reports version-unchecked when the probe throws", async () => {
	const status = await inspectWorkBuddyInstallation(() => DIRECT, async () => { throw new Error("timeout"); });
	assert.equal(status.state, "version-unchecked");
});

test("probe passes prefix args for a desktop node-script entry", async () => {
	// The seam receives the whole binary descriptor, so callers can assert
	// that [script] is forwarded before --version.
	let seen: CliBinary | null = null;
	await inspectWorkBuddyInstallation(() => SCRIPT, async (binary) => { seen = binary; return "2.176.0"; });
	assert.deepEqual(seen, SCRIPT);
});

test("readWorkBuddyVersion is exported as a binary-typed seam", () => {
	assert.equal(typeof readWorkBuddyVersion, "function");
});
