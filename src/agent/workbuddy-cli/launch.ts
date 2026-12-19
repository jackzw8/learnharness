import { spawn } from "node:child_process";

import { getConfiguredBinary, type CliBinary } from "./binary.ts";
import { inspectWorkBuddyInstallation, readWorkBuddyVersion, type ReadWorkBuddyVersion } from "./installation.ts";
import type { RunWorkBuddyCli } from "./stream.ts";

export class WorkBuddyLaunchError extends Error {}

/** Injectable seams keep all verification offline; production uses the installed CLI. */
export function createWorkBuddyLauncher({
	findBinary = getConfiguredBinary,
	readVersion = readWorkBuddyVersion,
	spawnProcess = spawn,
}: {
	findBinary?: () => CliBinary | null;
	readVersion?: ReadWorkBuddyVersion;
	spawnProcess?: typeof spawn;
} = {}): RunWorkBuddyCli {
	return async (args, options) => {
		if (options.signal?.aborted) throw new WorkBuddyLaunchError("Request was aborted");
		const binary = findBinary();
		if (!binary) return null;
		const status = await inspectWorkBuddyInstallation(() => binary, readVersion);
		if (status.state === "update-required") {
			throw new WorkBuddyLaunchError(`WorkBuddy CLI ${status.version} requires an update. LearnHarness requires at least ${status.minimumVersion}; update the CLI outside LearnHarness.`);
		}
		if (status.state !== "meets-minimum") {
			throw new WorkBuddyLaunchError("WorkBuddy CLI's version could not be checked. Check your installation outside LearnHarness and try again.");
		}
		if (options.signal?.aborted) throw new WorkBuddyLaunchError("Request was aborted");
		// No shell. Desktop-bundled entries carry [scriptPath] in prefixArgs.
		return spawnProcess(binary.command, [...binary.prefixArgs, ...args], {
			cwd: options.cwd, env: options.env, stdio: "pipe", windowsHide: true,
		});
	};
}
