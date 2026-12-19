import { getConfiguredBinary } from "../agent/workbuddy-cli/binary.ts";
import { readWorkBuddyModelIds, type ReadWorkBuddyModels } from "../agent/workbuddy-cli/models.ts";
import { setWorkBuddyCliModels, workbuddyCliModels } from "../agent/workbuddy-cli/provider.ts";
import { WORKBUDDY_CLI_PROVIDER } from "../agent/workbuddy-cli/constants.ts";

/**
 * Refresh the WorkBuddy CLI picker catalog from the installed CLI itself.
 * Called on every connection-catalog refresh (including GET /api/models),
 * but memoized: --help is a process spawn, so one success per process is
 * enough. A failed probe is NOT cached — the next refresh retries — and
 * leaves the fallback list in place.
 */
const STATE = Symbol.for("lh.workbuddy-cli-probe");
type ProbeState = { probed: boolean; ids: readonly string[] | null };
const stateGlobal = globalThis as typeof globalThis & { [STATE]?: ProbeState };

export async function refreshWorkBuddyCliModels(
	readModels: ReadWorkBuddyModels = readWorkBuddyModelIds,
	findBinary = getConfiguredBinary,
): Promise<readonly string[]> {
	const state = stateGlobal[STATE] ??= { probed: false, ids: null };
	if (state.probed && state.ids) return state.ids;
	const binary = findBinary();
	if (!binary) return workbuddyCliModels().map((m) => m.id);
	try {
		const ids = await readModels(binary);
		if (ids.length) {
			setWorkBuddyCliModels(ids);
			state.probed = true;
			state.ids = ids;
			return ids;
		}
	} catch { /* CLI unavailable or help format drift: keep the fallback. */ }
	return workbuddyCliModels().map((m) => m.id);
}

export function workbuddyCliCatalogIds(): readonly string[] {
	return workbuddyCliModels().map((m) => m.id);
}

export function isWorkBuddyCliProvider(provider: string): boolean {
	return provider === WORKBUDDY_CLI_PROVIDER;
}
