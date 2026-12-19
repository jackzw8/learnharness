/** Configured-only CodeBuddy CLI EXE resolution + settings path validation
 *  (2026-12-19). The D4 discovery tests stay in workbuddy-cli-binary.test.ts
 *  untouched — that code is retained but no production path calls it. */
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";

import { resolveConfiguredBinary } from "../src/agent/workbuddy-cli/binary.ts";
import { sanitizeConfiguredExePath } from "../src/core/settings.ts";
import { parseWorkBuddyCliSettingsBody } from "../src/server/settings-body.ts";

const WIN_EXE = "C:\\cli\\codebuddy.exe";
const POSIX_EXE = "/opt/cli/codebuddy.exe";

test("resolveConfiguredBinary returns the pinned exe with no prefix args", () => {
	assert.deepEqual(
		resolveConfiguredBinary({ exePath: WIN_EXE, platform: "win32", isFile: () => true }),
		{ command: path.win32.resolve(WIN_EXE), prefixArgs: [], label: "configured" },
	);
	assert.deepEqual(
		resolveConfiguredBinary({ exePath: POSIX_EXE, platform: "linux", isFile: () => true }),
		{ command: POSIX_EXE, prefixArgs: [], label: "configured" },
	);
});

test("resolveConfiguredBinary rejects empty, relative, non-exe and missing files", () => {
	for (const exePath of ["", "   ", "codebuddy.exe", "C:\\cli\\codebuddy.cmd"]) {
		assert.equal(resolveConfiguredBinary({ exePath, platform: "win32", isFile: () => true }), null, exePath);
	}
	assert.equal(resolveConfiguredBinary({ exePath: WIN_EXE, platform: "win32", isFile: () => false }), null);
});

test("resolveConfiguredBinary accepts an uppercase .EXE extension", () => {
	assert.ok(resolveConfiguredBinary({ exePath: "C:\\cli\\CODEBUDDY.EXE", platform: "win32", isFile: () => true }));
});

test("sanitizeConfiguredExePath keeps absolute paths, drops junk", () => {
	assert.equal(sanitizeConfiguredExePath(WIN_EXE), WIN_EXE);
	assert.equal(sanitizeConfiguredExePath(POSIX_EXE), POSIX_EXE);
	assert.equal(sanitizeConfiguredExePath("  /opt/cli/codebuddy.exe  "), "/opt/cli/codebuddy.exe");
	assert.equal(sanitizeConfiguredExePath("codebuddy.exe"), undefined);
	assert.equal(sanitizeConfiguredExePath("a".repeat(5000)), undefined);
	assert.equal(sanitizeConfiguredExePath(42), undefined);
});

const EXE_FOR_THIS_OS = process.platform === "win32" ? WIN_EXE : POSIX_EXE;

test("settings-body accepts an existing absolute .exe and keeps enabled", () => {
	const parsed = parseWorkBuddyCliSettingsBody(
		{ enabled: true, exePath: EXE_FOR_THIS_OS },
		(target) => target === path.resolve(EXE_FOR_THIS_OS),
	);
	assert.deepEqual(parsed, { ok: true, settings: { enabled: true, exePath: path.resolve(EXE_FOR_THIS_OS) } });
});

test("settings-body rejects a non-existent / non-exe / relative path", () => {
	const rej = (body: unknown) => parseWorkBuddyCliSettingsBody(body, () => true);
	assert.equal(rej({ exePath: "codebuddy.exe" }).ok, false);
	assert.equal(rej({ exePath: "/opt/cli/codebuddy.cmd" }).ok, false);
	assert.equal(rej({ exePath: 123 }).ok, false);
	assert.equal(
		parseWorkBuddyCliSettingsBody({ exePath: EXE_FOR_THIS_OS }, () => false).ok,
		false,
	);
});

test("settings-body clears a path on empty string and accepts a bare enabled toggle", () => {
	assert.deepEqual(parseWorkBuddyCliSettingsBody({ exePath: "" }, () => true), { ok: true, settings: {} });
	assert.deepEqual(parseWorkBuddyCliSettingsBody({ enabled: false }, () => true), { ok: true, settings: { enabled: false } });
	assert.deepEqual(parseWorkBuddyCliSettingsBody({}, () => true), { ok: true, settings: {} });
});
