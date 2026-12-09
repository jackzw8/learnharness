import { execFile } from "node:child_process";
import { tmpdir } from "node:os";

import { externalCliEnv } from "../../core/auth-env.ts";
import { type CliBinary } from "./binary.ts";

/**
 * WorkBuddy CLI's model list is version-specific (v2.185.0 ships 17 ids,
 * older builds shipped a different set). A fixed alias allowlist goes stale
 * and may name ids the installed CLI no longer accepts, so the picker is
 * fed from what the installed CLI advertises instead.
 *
 * Source: `codebuddy --help`, the `--model <model>` line's
 * "Currently supported: (...)" envelope. Read-only and unauthenticated —
 * no inference, no account, no billing (docs/workbuddy-cli.md P11). The
 * tier aliases (fast/balanced/deep-model) are deliberately NOT merged in:
 * they are internal routing tiers, not ids accepted by --model.
 */

export type ReadWorkBuddyModels = (binary: CliBinary) => Promise<string[]>;

const SUPPORTED_RE = /--model\s+<model>[^\n]*?Currently supported:\s*\(([^)]*)\)/;
const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const MAX_HELP_BYTES = 256 * 1024;
const HELP_TIMEOUT_MS = 5_000;

/** Parse the --model line of `codebuddy --help`. Pure; returns [] on drift. */
export function parseWorkBuddyModelIds(help: string): string[] {
	const match = SUPPORTED_RE.exec(help);
	if (!match) return [];
	const seen = new Set<string>();
	const ids: string[] = [];
	for (const raw of match[1]!.split(",")) {
		const id = raw.trim();
		if (MODEL_ID_RE.test(id) && !seen.has(id)) { seen.add(id); ids.push(id); }
	}
	return ids;
}

/** Read-only --help probe. No auth, no inference; never spawns a shell. */
export const readWorkBuddyModelIds: ReadWorkBuddyModels = (binary) => new Promise((resolve, reject) => {
	execFile(binary.command, [...binary.prefixArgs, "--help"], {
		cwd: tmpdir(), env: externalCliEnv(), windowsHide: true,
		timeout: HELP_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_HELP_BYTES,
	}, (error, stdout) => error ? reject(error) : resolve(parseWorkBuddyModelIds(stdout)));
});
