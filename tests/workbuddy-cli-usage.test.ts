/**
 * WorkBuddy CLI usage semantics: unpriced placeholders, CLI billing, no credits.
 * Token totals come from stream usage only; usage_update snapshots are not added.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { WORKBUDDY_CLI_FALLBACK_MODELS } from "../src/agent/workbuddy-cli/provider.ts";
import { parseCliLine } from "../src/agent/workbuddy-cli/cli-events.ts";

test("models are unpriced: every cost field is zero", () => {
	for (const model of WORKBUDDY_CLI_FALLBACK_MODELS) {
		assert.equal(model.cost.input, 0);
		assert.equal(model.cost.output, 0);
		assert.equal(model.cost.cacheRead, 0);
		assert.equal(model.cost.cacheWrite, 0);
	}
});

test("usage_update is surfaced as a snapshot event, not a token delta", () => {
	const event = parseCliLine(JSON.stringify({
		type: "system", subtype: "usage_update",
		usage: { input_tokens: 100, output_tokens: 20 },
	}));
	assert.deepEqual(event, { type: "usageUpdate", usage: { input: 100, output: 20 } });
});

test("result-line credits are never parsed into a dollar cost", () => {
	// A result event carrying credits yields no usage event at all; credits
	// must not leak into total_cost_usd (unpriced contract).
	const event = parseCliLine(JSON.stringify({
		type: "result", is_error: false, result: "done",
		usage: { input_tokens: 100 }, cost: 1.25, credits: 42,
	}));
	assert.equal(event, null);
});

test("task_* events carry no usage into the token count", () => {
	for (const subtype of ["task_started", "task_progress", "task_updated", "task_notification"]) {
		const event = parseCliLine(JSON.stringify({ type: "system", subtype, usage: { input_tokens: 999 } }));
		assert.equal(event, null, `${subtype} must be ignored`);
	}
});
