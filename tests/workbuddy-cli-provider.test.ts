/**
 * WorkBuddy CLI provider catalog (src/agent/workbuddy-cli/provider.ts).
 * D2: fixed alias allowlist from the v2.176.0 --help model list (P14).
 */
import assert from "node:assert/strict";
import test from "node:test";

import { clampThinkingLevel, createAssistantMessageEventStream, createModels, getSupportedThinkingLevels } from "@earendil-works/pi-ai";

import { WORKBUDDY_CLI_PROVIDER } from "../src/agent/workbuddy-cli/constants.ts";
import { createWorkBuddyCliProvider, WORKBUDDY_CLI_MODELS } from "../src/agent/workbuddy-cli/provider.ts";

function createCollection() {
	const collection = createModels();
	collection.setProvider(createWorkBuddyCliProvider(() => createAssistantMessageEventStream()));
	return collection;
}

test("fixed allowlist has the S1-verified model ids", () => {
	assert.deepEqual(
		WORKBUDDY_CLI_MODELS.map((m) => m.id),
		["balanced-model", "deep-model", "hy4std", "glm-5.3", "deepseek-v4-pro", "kimi-k3.1-pro"],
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
	assert.equal((await collection.getAvailable(WORKBUDDY_CLI_PROVIDER)).length, WORKBUDDY_CLI_MODELS.length);
});
