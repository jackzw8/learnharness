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
 * D2: fixed alias allowlist first, dynamic discovery later. IDs are taken from
 * the CLI's --help model list (owner-selected subset, 2026-11-25); they are CLI
 * model IDs, not pinned underlying versions. Full CLI v2.185.0 offers 19 ids;
 * this is the deliberately narrowed set exposed in LearnHarness' picker.
 */
export const WORKBUDDY_CLI_MODELS: readonly Model<Api>[] = [
	{ ...SHARED_MODEL_FIELDS, id: "fast-model", name: "WorkBuddy Fast" },
	{ ...SHARED_MODEL_FIELDS, id: "balanced-model", name: "WorkBuddy Balanced" },
	{ ...SHARED_MODEL_FIELDS, id: "deep-model", name: "WorkBuddy Deep" },
	{ ...SHARED_MODEL_FIELDS, id: "hy4std", name: "WorkBuddy HY4" },
	{ ...SHARED_MODEL_FIELDS, id: "hy4flash", name: "WorkBuddy HY4 Flash" },
	{ ...SHARED_MODEL_FIELDS, id: "deepseek-v4.1-flash", name: "WorkBuddy DeepSeek V4.1 Flash" },
	{ ...SHARED_MODEL_FIELDS, id: "glm-5.3", name: "WorkBuddy GLM 5.3" },
	{ ...SHARED_MODEL_FIELDS, id: "glm-5.3-flash", name: "WorkBuddy GLM 5.3 Flash" },
];

export function createWorkBuddyCliProvider(streamSimple: StreamFunction<Api, SimpleStreamOptions>): Provider {
	return createProvider({
		id: WORKBUDDY_CLI_PROVIDER,
		name: "WorkBuddy CLI",
		auth: { apiKey: { name: "WorkBuddy CLI", resolve: async () => ({ auth: {}, source: "WorkBuddy CLI" }) } },
		models: WORKBUDDY_CLI_MODELS,
		api: { stream: streamSimple, streamSimple },
	});
}
