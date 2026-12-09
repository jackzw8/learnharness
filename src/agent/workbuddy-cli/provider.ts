import { createProvider, type Api, type Model, type Provider, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";

import { WORKBUDDY_CLI_API, WORKBUDDY_CLI_PROVIDER } from "./constants.ts";

const SHARED_MODEL_FIELDS = {
	api: WORKBUDDY_CLI_API,
	provider: WORKBUDDY_CLI_PROVIDER,
	baseUrl: "",
	input: ["text", "image"],
	// Pi-required placeholders, not prices: the CLI's own auth/routing
	// determines charges. Server pricing and the client catalog report unpriced.
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: true,
	// CodeBuddy --effort levels verified in v2.176.0 --help (S1 P3/P10).
	thinkingLevelMap: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
} satisfies Omit<Model<Api>, "id" | "name">;

/**
 * Used only before the installed CLI has been probed. The original owner-
 * selected alias set (2026-11-25): tier aliases are internal routing tiers,
 * and hy4std/hy4flash were never confirmed by the CLI. A successful probe
 * REPLACES this list wholesale — no overlay — so stale ids never reach the
 * picker; a failed probe leaves it in place so the picker is not empty.
 */
export const WORKBUDDY_CLI_FALLBACK_IDS: readonly string[] = [
	"fast-model", "balanced-model", "deep-model",
	"hy4std", "hy4flash", "deepseek-v4.1-flash", "glm-5.3", "glm-5.3-flash",
];

export function workbuddyCliModelFromId(id: string): Model<Api> {
	return { ...SHARED_MODEL_FIELDS, id, name: id };
}

/** Stable fixture list for offline tests; production uses workbuddyCliModels(). */
export const WORKBUDDY_CLI_FALLBACK_MODELS: readonly Model<Api>[] = WORKBUDDY_CLI_FALLBACK_IDS.map(workbuddyCliModelFromId);

export function fallbackWorkBuddyCliModels(): Model<Api>[] {
	return WORKBUDDY_CLI_FALLBACK_IDS.map(workbuddyCliModelFromId);
}

/**
 * Process-wide probed snapshot. The server's catalog refresh installs it;
 * every picker / engine lookup reads the same list without re-probing.
 * Keyed on globalThis because Next can instantiate route modules more than
 * once, and all of them must see one catalog.
 */
const MODELS_KEY = Symbol.for("lh.workbuddy-cli-models");
const modelsGlobal = globalThis as typeof globalThis & { [MODELS_KEY]?: readonly Model<Api>[] };

export function setWorkBuddyCliModels(ids: readonly string[]): void {
	if (!ids.length) return;
	modelsGlobal[MODELS_KEY] = ids.map(workbuddyCliModelFromId);
}

export function workbuddyCliModels(): readonly Model<Api>[] {
	return modelsGlobal[MODELS_KEY] ?? fallbackWorkBuddyCliModels();
}

export function createWorkBuddyCliProvider(streamSimple: StreamFunction<Api, SimpleStreamOptions>): Provider {
	const provider = createProvider({
		id: WORKBUDDY_CLI_PROVIDER,
		name: "WorkBuddy CLI",
		auth: { apiKey: { name: "WorkBuddy CLI", resolve: async () => ({ auth: {}, source: "WorkBuddy CLI" }) } },
		models: fallbackWorkBuddyCliModels(),
		api: { stream: streamSimple, streamSimple },
	});
	return {
		...provider,
		getModels: () => workbuddyCliModels(),
		getAllModels: () => workbuddyCliModels(),
	};
}
