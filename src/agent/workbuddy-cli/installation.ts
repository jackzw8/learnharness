import fs from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";

import { cliAuthFilePath, cliEnv } from "./env.ts";
import {
	WORKBUDDY_CLI_MINIMUM_VERSION,
	type WorkBuddyCliStatus,
	type WorkBuddyCliAuthStatus,
	type WorkBuddyCliAuthAccount,
} from "../../core/contracts/workbuddy-cli.ts";
import { configuredExePath, getConfiguredBinary, type CliBinary } from "./binary.ts";

export type ReadWorkBuddyVersion = (binary: CliBinary) => Promise<string>;

/** Read-only version probe. No auth-status command, model call, or credential
 *  inspection. Every child receives cliEnv() so a version check and the login
 *  TUI share the same credential root. */
export const readWorkBuddyVersion: ReadWorkBuddyVersion = (binary) => new Promise((resolve, reject) => {
	execFile(binary.command, [...binary.prefixArgs, "--version"], {
		cwd: tmpdir(), env: cliEnv(), windowsHide: true,
		timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4_096,
	}, (error, stdout) => error ? reject(error) : resolve(stdout));
});

export async function inspectWorkBuddyInstallation(
	findBinary: () => CliBinary | null = getConfiguredBinary,
	readVersion: ReadWorkBuddyVersion = readWorkBuddyVersion,
): Promise<WorkBuddyCliStatus> {
	const base = { version: null, minimumVersion: WORKBUDDY_CLI_MINIMUM_VERSION };
	const binary = findBinary();
	if (!binary) return { ...base, state: "not-found" };
	try {
		const output = await readVersion(binary);
		// Expose only a version, never arbitrary CLI stdout/stderr or an absolute path.
		const match = /^(\d+)\.(\d+)\.(\d+)\s*$/.exec(output.trim());
		if (!match) return { ...base, state: "version-unchecked" };
		const parts = match.slice(1).map(Number);
		if (!parts.every(Number.isSafeInteger)) return { ...base, state: "version-unchecked" };
		const minimum = WORKBUDDY_CLI_MINIMUM_VERSION.split(".").map(Number);
		const differing = parts.findIndex((part, index) => part !== minimum[index]);
		const meetsMinimum = differing === -1 || parts[differing]! > minimum[differing]!;
		return { ...base, version: parts.join("."), state: meetsMinimum ? "meets-minimum" : "update-required" };
	} catch {
		return { ...base, state: "version-unchecked" };
	}
}

// ─── Read-only auth status (no CLI spawn, no network) ──────────────────────
// The native exe has no auth-status subcommand. We only inspect the credential
// file's account metadata: we never decrypt it, never read auth tokens and
// never check expiry. Tokens going stale is surfaced by inference as
// "Authentication required" and handled by a manual "Sign in again".

const ACCOUNT_FIELD_MAX = 200;

/** Whitelist one display-only string. Oversized/garbage values are dropped,
 *  never forwarded — and no token field is ever read. */
function safeDisplayText(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= ACCOUNT_FIELD_MAX ? value : undefined;
}

const defaultExists = (target: string): boolean => {
	try { return fs.existsSync(target); } catch { return false; }
};
const defaultIsFile = (target: string): boolean => {
	try { return fs.statSync(target).isFile(); } catch { return false; }
};
const defaultReadFile = (target: string): string => fs.readFileSync(target, "utf8");

export type AuthStatusDeps = {
	/** Overridable for tests; production reads the pinned EXE path from settings. */
	exePath?: () => string | undefined;
	authFilePath?: (env: NodeJS.ProcessEnv) => string;
	env?: NodeJS.ProcessEnv;
	exists?: (target: string) => boolean;
	isFile?: (target: string) => boolean;
	readFile?: (target: string) => string;
};

export function inspectWorkBuddyAuthStatus(deps: AuthStatusDeps = {}): WorkBuddyCliAuthStatus {
	const configuredPath = (deps.exePath ?? configuredExePath)();
	if (!configuredPath) return { state: "not-configured" };

	const env = deps.env ?? process.env;
	const authFile = (deps.authFilePath ?? cliAuthFilePath)(env);
	const exists = deps.exists ?? defaultExists;
	const isFile = deps.isFile ?? defaultIsFile;
	const readFile = deps.readFile ?? defaultReadFile;

	if (!exists(authFile) || !isFile(authFile)) return { state: "not-logged-in" };
	if (exists(`${authFile}.logout`)) return { state: "not-logged-in" };

	let parsed: unknown;
	try { parsed = JSON.parse(readFile(authFile)); }
	catch { return { state: "unknown" }; }
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { state: "not-logged-in" };

	const root = parsed as Record<string, unknown>;
	const session = root.session && typeof root.session === "object" && !Array.isArray(root.session)
		? root.session as Record<string, unknown>
		: root;
	if (!session.auth || typeof session.auth !== "object" || !session.account || typeof session.account !== "object") {
		return { state: "not-logged-in" };
	}

	// Codec-encoded auth leaves account metadata readable. If a field is
	// encrypted or absent, simply omit it — the state stays "logged-in".
	const acc = session.account as Record<string, unknown>;
	const account: WorkBuddyCliAuthAccount = {};
	const nickname = safeDisplayText(acc.nickname);
	const userId = safeDisplayText(acc.uid);
	const enterpriseName = safeDisplayText(acc.enterpriseName);
	const authType = safeDisplayText(acc.type);
	if (nickname) account.nickname = nickname;
	if (userId) account.userId = userId;
	if (enterpriseName) account.enterpriseName = enterpriseName;
	if (authType) account.authType = authType;

	const result: WorkBuddyCliAuthStatus = { state: "logged-in" };
	if (Object.keys(account).length) result.account = account;
	return result;
}
