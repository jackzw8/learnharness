import { getConfiguredBinary, setConfiguredExePathProvider } from "../agent/workbuddy-cli/binary.ts";
import { settingsStore } from "../store/settings.ts";

// Register the settings reader once at module load. This module is imported
// by keys.ts / model-catalog.ts, so every admission and inference path has
// the provider installed before a CLI binary is ever resolved.
setConfiguredExePathProvider(() => settingsStore.readSettings()?.workbuddyCli?.exePath);

/** Fresh admission state, not a process-wide cache. Existing runs retain
 * their engines; only new chat/job/extraction/compaction admissions consult it. */
export function workbuddyCliEnabled(): boolean {
	return settingsStore.readSettings()?.workbuddyCli?.enabled === true;
}

/** Installation/opt-in availability only, never authenticated readiness. */
export function workbuddyCliAvailable(): boolean {
	return workbuddyCliEnabled() && getConfiguredBinary() !== null;
}
