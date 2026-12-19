/** Credential isolation for the CodeBuddy CLI (2026-12-19). Every child —
 *  the login TUI, the version/help probes and headless inference — must read
 *  the SAME auth file under this app's userData, never the machine-wide
 *  `~/.codebuddy` / `LocalAppData/CodeBuddyExtension` install.
 *
 *  Electron passes LH_CLI_CONFIG_DIR (the userData/cli-config directory);
 *  outside Electron we fall back under LH_DATA_DIR so the standalone server
 *  behaves identically. `externalCliEnv()` strips LearnHarness-only secret
 *  injections first, then we add the three CLI variables — no LearnHarness
 *  API secret ever reaches the CLI. */

import path from "node:path";
import { tmpdir } from "node:os";

import { externalCliEnv } from "../../core/auth-env.ts";

/** The auth file name is the productAuthId used by the native exe. */
const AUTH_RELATIVE = path.join("auth", "Tencent-Cloud.coding-copilot.info");

export function cliConfigDir(env: NodeJS.ProcessEnv = process.env): string {
	const pinned = env.LH_CLI_CONFIG_DIR;
	if (pinned && pinned.trim()) return path.resolve(pinned);
	const data = env.LH_DATA_DIR;
	return path.resolve(data && data.trim() ? data : path.join(tmpdir(), "learnharness-data"), "cli-config");
}

export function cliAuthFilePath(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(cliConfigDir(env), AUTH_RELATIVE);
}

/** The single env builder for ALL CodeBuddy CLI child processes. */
export function cliEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const dir = cliConfigDir(env);
	return {
		...externalCliEnv(env),
		CODEBUDDY_CONFIG_DIR: dir,
		WORKBUDDY_CONFIG_DIR: dir,
		CODEBUDDY_AUTH_FILE_PATH: cliAuthFilePath(env),
	};
}
