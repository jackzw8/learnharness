export const WORKBUDDY_CLI_PROVIDER = "workbuddy-cli";
export const WORKBUDDY_CLI_API = "workbuddy-cli";

/** Installation/version only. Never an authentication, quota, or billing verdict. */
export interface WorkBuddyCliStatus {
	state: "not-found" | "meets-minimum" | "update-required" | "version-unchecked";
	version: string | null;
	minimumVersion: string;
}

/** Read-only authentication view for the EXE-configuration screen. Never a
 *  token/quota/billing verdict: account fields are display-only metadata
 *  whitelisted before they ever cross to the renderer. */
export const WORKBUDDY_CLI_AUTH_STATES = ["not-configured", "not-logged-in", "logged-in", "unknown"] as const;
export type WorkBuddyCliAuthState = (typeof WORKBUDDY_CLI_AUTH_STATES)[number];

export interface WorkBuddyCliAuthAccount {
	nickname?: string;
	userId?: string;
	enterpriseName?: string;
	authType?: string;
}

export interface WorkBuddyCliAuthStatus {
	state: WorkBuddyCliAuthState;
	account?: WorkBuddyCliAuthAccount;
}

// Minimum version is keyed to the CLI capabilities the adapter depends on:
// --tools "" (verified in 2.176.0 help as "disable all"), --strict-mcp-config,
// --mcp-config, and stable stream-json fields. It is NOT keyed to
// --permission-prompts none (no cbc equivalent exists; verified absent in 2.176.0).
// There is no official first-introduction version for these flags: 2.176.0 is the
// locally verified working baseline, not an official stability contract. Unverified
// or older installations report version-unchecked / update-required and fail closed.
export const WORKBUDDY_CLI_MINIMUM_VERSION = "2.176.0";

/** Shown when no D4 discovery level finds a CLI: the fix is a PATH/config change by the user. */
export const WORKBUDDY_CLI_PATH_HINT = "Add the folder containing codebuddy or cbc to PATH, or set WORKBUDDY_CLI_PATH to the CLI script (keep node.exe beside it on Windows). Then use Check again.";

// Security contract (see docs/workbuddy-cli.md and the project's MCP-Admission doc):
// - Unique identity is host-defined; claudecode/toolUseId has no verified CodeBuddy
//   equivalent (absent in 2.176.0 dist). Missing/blank/duplicate identity -> reject.
// - Never fall back to name+args matching; there is no stdout-only execution path.
// - -y is headless-required and equivalent to bypassPermissions, so capability
//   containment relies on --tools "" + --disallowedTools + init.tools machine check.
// - Never set CODEBUDDY_IS_SANDBOX=1 (official docs: high-risk full pass).
