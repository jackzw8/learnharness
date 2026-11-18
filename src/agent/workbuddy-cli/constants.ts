export { WORKBUDDY_CLI_PROVIDER, WORKBUDDY_CLI_API } from "../../core/contracts/workbuddy-cli.ts";

/** Names looked up on PATH. Unlike claude-code, CodeBuddy can also be a node script. */
export const WORKBUDDY_CLI_NAMES = ["codebuddy", "cbc"] as const;

/** Desktop-app bundled CLI (P12: a node script, not a native .exe). */
export const WORKBUDDY_DESKTOP_CLI_RELATIVE = "resources/app.asar.unpacked/cli/bin/codebuddy";

export enum WorkBuddyCliError {
	CliNotFound = "WorkBuddy CLI not found",
	NotSignedIn = "not signed in",
}
