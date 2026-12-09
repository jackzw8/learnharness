/**
 * WorkBuddy CLI provider catalog (src/agent/workbuddy-cli/provider.ts).
 * D2: fixed alias allowlist — owner-selected subset of the CLI --help list.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { clampThinkingLevel, createAssistantMessageEventStream, createModels, getSupportedThinkingLevels } from "@earendil-works/pi-ai";

import { WORKBUDDY_CLI_PROVIDER } from "../src/agent/workbuddy-cli/constants.ts";
import { createWorkBuddyCliProvider, WORKBUDDY_CLI_FALLBACK_MODELS } from "../src/agent/workbuddy-cli/provider.ts";

function createCollection() {
	const collection = createModels();
	collection.setProvider(createWorkBuddyCliProvider(() => createAssistantMessageEventStream()));
	return collection;
}

test("fixed allowlist has the owner-selected model ids", () => {
	assert.deepEqual(
		WORKBUDDY_CLI_FALLBACK_MODELS.map((m) => m.id),
		["fast-model", "balanced-model", "deep-model", "hy4std", "hy4flash", "deepseek-v4.1-flash", "glm-5.3", "glm-5.3-flash"],
	);
});

test("supports the cbc effort levels", () => {
	for (const model of createCollection().getModels(WORKBUDDY_CLI_PROVIDER)) {
		assert.deepEqual(getSupportedThinkingLevels(model), ["minimal", "low", "medium", "high", "xhigh", "max"]);
		assert.equal(clampThinkingLevel(model, "off"), "minimal");
	}
});

test("accepts text and image input", () => {
	for (const model of createCollection().getModels(WORKBUDDY_CLI_PROVIDER)) {
		assert.deepEqual(model.input, ["text", "image"]);
	}
});

test("every cost field is zero (unpriced)", () => {
	for (const model of createCollection().getModels(WORKBUDDY_CLI_PROVIDER)) {
		assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	}
});

test("auth resolves as configured without any key", async () => {
	const collection = createCollection();
	assert.ok(await collection.checkAuth(WORKBUDDY_CLI_PROVIDER));
	assert.equal((await collection.getAvailable(WORKBUDDY_CLI_PROVIDER)).length, WORKBUDDY_CLI_FALLBACK_MODELS.length);
});
