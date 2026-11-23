export type WorkBuddyLiveProcess = {
	readonly owner: symbol;
	readonly sessionId: string | undefined;
	toolCallIds: string[];
	kill(): void;
};

// Tool calls usually call back within seconds, but a question tool holds its
// call until the learner answers. This idle cap stays below the CLI's 30min
// MCP tool timeout so LearnHarness kills the process before the CLI gives up.
export const WORKBUDDY_LIVE_PROCESS_IDLE_TIMEOUT_MS = 10 * 60_000;

/** Test seam (mirrors claude-code liveProcessIdleTimeoutMs). */
export const workbuddyLiveProcessIdleTimeoutMs = { current: WORKBUDDY_LIVE_PROCESS_IDLE_TIMEOUT_MS };

const liveProcesses = new Map<WorkBuddyLiveProcess, NodeJS.Timeout>();

export function addWorkBuddyLiveProcess(process: WorkBuddyLiveProcess): void {
	removeWorkBuddyLiveProcess(process);
	const timer = setTimeout(() => {
		removeWorkBuddyLiveProcess(process);
		process.kill();
	}, workbuddyLiveProcessIdleTimeoutMs.current);
	timer.unref();
	liveProcesses.set(process, timer);
}

function hasSameIds(ids: string[], otherIds: string[]): boolean {
	return ids.length === otherIds.length && new Set(otherIds).size === otherIds.length && ids.every((id) => otherIds.includes(id));
}

export function getWorkBuddyLiveProcess(toolCallIds: string[], owner: symbol, sessionId: string | undefined): WorkBuddyLiveProcess | null {
	if (!sessionId || toolCallIds.length === 0) return null;
	for (const process of liveProcesses.keys()) {
		if (process.owner === owner && process.sessionId === sessionId && hasSameIds(process.toolCallIds, toolCallIds)) return process;
	}
	return null;
}

export function removeWorkBuddyLiveProcess(process: WorkBuddyLiveProcess): void {
	clearTimeout(liveProcesses.get(process));
	liveProcesses.delete(process);
}
