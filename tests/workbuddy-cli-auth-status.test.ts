/** Read-only auth-status inspection + credential isolation env (2026-12-19).
 *  No CLI process, no network, no token ever crosses this seam. */
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";

import { inspectWorkBuddyAuthStatus } from "../src/agent/workbuddy-cli/installation.ts";
import { cliAuthFilePath, cliConfigDir, cliEnv } from "../src/agent/workbuddy-cli/env.ts";

const EXE = "C:\\cli\\codebuddy.exe";
const AUTH_FILE = "C:\\cfg\\cli-config\\auth\\Tencent-Cloud.coding-copilot.info";

function inspectFiles(files: Map<string, string>) {
	return inspectWorkBuddyAuthStatus({
		exePath: () => EXE,
		authFilePath: () => AUTH_FILE,
		exists: (p) => files.has(p),
		isFile: (p) => files.has(p),
		readFile: (p) => files.get(p) ?? "",
	});
}

test("not-configured when no EXE path is pinned", () => {
	assert.deepEqual(inspectWorkBuddyAuthStatus({ exePath: () => undefined }), { state: "not-configured" });
});

test("not-logged-in when the credential file is absent", () => {
	assert.deepEqual(inspectFiles(new Map()), { state: "not-logged-in" });
});

test("a logout marker wins over a still-present credential file", () => {
	const files = new Map([
		[AUTH_FILE, JSON.stringify({ auth: {}, account: { uid: "u-1", nickname: "张三" } })],
		[`${AUTH_FILE}.logout`, ""],
	]);
	assert.deepEqual(inspectFiles(files), { state: "not-logged-in" });
});

test("logged-in extracts only the four whitelisted account fields", () => {
	const files = new Map([[AUTH_FILE, JSON.stringify({
		auth: { accessToken: "SECRET-TOKEN", refreshToken: "SECRET-REFRESH" },
		account: { uid: "u-123", nickname: "张三", enterpriseName: "某企业", type: "personal", extra: "IGNORED" },
	})]]);
	const status = inspectFiles(files);
	assert.equal(status.state, "logged-in");
	assert.deepEqual(status.account, {
		nickname: "张三", userId: "u-123", enterpriseName: "某企业", authType: "personal",
	});
	assert.ok(!JSON.stringify(status).includes("SECRET"));
});

test("a nested session object is read as well as a flat one", () => {
	const files = new Map([[AUTH_FILE, JSON.stringify({
		session: { auth: {}, account: { uid: "u-2", nickname: "李四" } },
	})]]);
	assert.deepEqual(inspectFiles(files), { state: "logged-in", account: { nickname: "李四", userId: "u-2" } });
});

test("unreadable account metadata degrades to logged-in without an account", () => {
	const files = new Map([[AUTH_FILE, JSON.stringify({ auth: {}, account: { ciphertext: "opaque" } })]]);
	assert.deepEqual(inspectFiles(files), { state: "logged-in" });
});

test("missing auth/account is not-logged-in; corrupt JSON is unknown", () => {
	assert.deepEqual(inspectFiles(new Map([[AUTH_FILE, JSON.stringify({ account: {} })]])), { state: "not-logged-in" });
	assert.deepEqual(inspectFiles(new Map([[AUTH_FILE, "{not json"]])), { state: "unknown" });
});

test("oversized account strings are dropped", () => {
	const files = new Map([[AUTH_FILE, JSON.stringify({ auth: {}, account: { nickname: "x".repeat(300) } })]]);
	assert.deepEqual(inspectFiles(files), { state: "logged-in" });
});

test("cliEnv injects all three isolation variables and strips desktop secrets", () => {
	const env = cliEnv({ NODE_ENV: "test", PATH: "/bin", LH_DESKTOP_API_SECRET: "s3cret", LH_DATA_DIR: "/data" });
	assert.equal(env.CODEBUDDY_CONFIG_DIR, path.resolve("/data", "cli-config"));
	assert.equal(env.WORKBUDDY_CONFIG_DIR, env.CODEBUDDY_CONFIG_DIR);
	assert.equal(env.CODEBUDDY_AUTH_FILE_PATH, path.join(env.CODEBUDDY_CONFIG_DIR!, "auth", "Tencent-Cloud.coding-copilot.info"));
	assert.equal(env.LH_DESKTOP_API_SECRET, undefined);
});

test("LH_CLI_CONFIG_DIR pins the config root and the auth file path", () => {
	assert.equal(cliConfigDir({ NODE_ENV: "test", LH_CLI_CONFIG_DIR: "/custom/config" }), path.resolve("/custom/config"));
	assert.equal(
		cliAuthFilePath({ NODE_ENV: "test", LH_CLI_CONFIG_DIR: "/custom/config" }),
		path.join(path.resolve("/custom/config"), "auth", "Tencent-Cloud.coding-copilot.info"),
	);
});
