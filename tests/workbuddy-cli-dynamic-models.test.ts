/**
 * Dynamic WorkBuddy CLI model discovery: parse the installed CLI's --help,
 * replace (not overlay) the stale alias allowlist, and degrade honestly.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { parseWorkBuddyModelIds } from "../src/agent/workbuddy-cli/models.ts";
import { fallbackWorkBuddyCliModels, workbuddyCliModels, workbuddyCliModelFromId } from "../src/agent/workbuddy-cli/provider.ts";

const HELP = `Usage: codebuddy [options]
  --model <model>  Model for the current session. Please provide the model ID. Currently supported: (hy4-preview, hy3, deepseek-v4.1-flash, glm-5.3, kimi-k3-2)
  --max-turns <number>  Limit turns
`;

test("parses all ids from the --model help line", () => {
	assert.deepEqual(parseWorkBuddyModelIds(HELP), ["hy4-preview", "hy3", "deepseek-v4.1-flash", "glm-5.3", "kimi-k3-2"]);
});

test("drift or a different help layout yields no ids, never garbage", () => {
	assert.deepEqual(parseWorkBuddyModelIds("no model line here"), []);
	assert.deepEqual(parseWorkBuddyModelIds("--model <model> Currently supported: ()"), []);
	assert.deepEqual(parseWorkBuddyModelIds("--model <model> Currently supported: (good, ../bad, good, two words)"), ["good"]);
});

test("a probed id becomes a catalog model with honest external-CLI metadata", () => {
	const model = workbuddyCliModelFromId("kimi-k3-2");
	assert.equal(model.id, "kimi-k3-2");
	assert.equal(model.provider, "workbuddy-cli");
	assert.equal(model.api, "workbuddy-cli");
	assert.equal(model.cost.input, 0);
	assert.ok(model.reasoning);
});

test("fallback exists so a failed probe never empties the picker", () => {
	assert.ok(fallbackWorkBuddyCliModels().length >= 8);
	assert.deepEqual(workbuddyCliModels().map((m) => m.id), fallbackWorkBuddyCliModels().map((m) => m.id));
});
