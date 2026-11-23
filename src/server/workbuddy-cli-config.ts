import { getWorkBuddyBinary } from "../agent/workbuddy-cli/binary.ts";
import { settingsStore } from "../store/settings.ts";

/** Fresh admission state, not a process-wide cache. Existing runs retain
 * their engines; only new chat/job/extraction/compaction admissions consult it. */
export function workbuddyCliEnabled(): boolean {
	return settingsStore.readSettings()?.workbuddyCli?.enabled === true;
}

/** Installation/opt-in availability only, never authenticated readiness. */
export function workbuddyCliAvailable(): boolean {
	return workbuddyCliEnabled() && getWorkBuddyBinary() !== null;
}
