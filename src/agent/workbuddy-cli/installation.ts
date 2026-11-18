import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { externalCliEnv } from "../../core/auth-env.ts";
import { WORKBUDDY_CLI_MINIMUM_VERSION, type WorkBuddyCliStatus } from "../../core/contracts/workbuddy-cli.ts";
import { getWorkBuddyBinary, type CliBinary } from "./binary.ts";

export type ReadWorkBuddyVersion = (binary: CliBinary) => Promise<string>;

/** No shell, auth-status command, model call, or credential-file inspection. */
export const readWorkBuddyVersion: ReadWorkBuddyVersion = (binary) => new Promise((resolve, reject) => {
	execFile(binary.command, [...binary.prefixArgs, "--version"], {
		cwd: tmpdir(), env: externalCliEnv(), windowsHide: true,
		timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4_096,
	}, (error, stdout) => error ? reject(error) : resolve(stdout));
});

export async function inspectWorkBuddyInstallation(
	findBinary: () => CliBinary | null = getWorkBuddyBinary,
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
