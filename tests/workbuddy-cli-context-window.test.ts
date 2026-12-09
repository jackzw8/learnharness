/**
 * S4 context window: unknown stays unknown; only a positive integer actually
 * reported by the CLI becomes a session budget. Cost is never derived.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { WORKBUDDY_CLI_FALLBACK_MODELS } from "../src/agent/workbuddy-cli/provider.ts";
import { contextWindowFromLine, contextWindowFromValue, WorkBuddyContextWindowProbe } from "../src/agent/workbuddy-cli/context-window.ts";
import { asAgentMessages, cliContextWindowOf, toLlmMessages, type LhMessage } from "../src/core/native-messages.ts";
import { toModelDto } from "../src/server/model-catalog.ts";
import { catalogLimits } from "../components/model-picker.tsx";
import { contextLimitForModel, formatContextMeasurement } from "../components/stats-bar.tsx";

test("positive CLI-reported budgets are accepted; usage and zero placeholders are not", () => {
	assert.equal(contextWindowFromValue({ modelUsage: { "fast-model": { contextWindow: 200_000 } } }), 200_000);
	assert.equal(contextWindowFromValue({ _meta: { "codebuddy.ai/contextWindow": 128_000 } }), 128_000);
	assert.equal(contextWindowFromValue({ contextWindow: 65_536 }), 65_536);
	assert.equal(contextWindowFromValue({ usage: { contextWindow: 32_000 } }), 32_000);
	assert.equal(contextWindowFromValue({ modelUsage: { "fast-model": { contextWindow: 200_000 } } }, "fast-model"), 200_000);
	assert.equal(contextWindowFromValue({ modelUsage: { "fast-model": { contextWindow: 200_000 } } }, "deep-model"), undefined, "never borrow another model's budget");
	// Real v2.185.0 observation: contextWindow=0 and contextUsed is usage, not a budget.
	assert.equal(contextWindowFromLine(JSON.stringify({
		type: "result",
		modelUsage: { "fast-model": { contextWindow: 0, maxOutputTokens: 0 } },
		_meta: { "codebuddy.ai/contextUsed": 21_737 },
	})), undefined);
	for (const tokens of [null, undefined, 0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, "200000"]) {
		assert.equal(contextWindowFromValue({ modelUsage: { m: { contextWindow: tokens } } }), undefined);
	}
	assert.equal(contextWindowFromLine("{not json"), undefined);
	assert.equal(contextWindowFromValue(null), undefined);
});

test("probe is passive and never turns missing metadata into a prompt or a guess", () => {
	const windows: number[] = [];
	const probe = new WorkBuddyContextWindowProbe((tokens) => windows.push(tokens), "fast-model");
	probe.handle(JSON.stringify({ type: "system", subtype: "init", model: "fast-model" }));
	probe.handle(JSON.stringify({ type: "system", subtype: "usage_update", _meta: { "codebuddy.ai/contextUsed": 42 } }));
	assert.deepEqual(windows, [], "no control requests, no inferred budget");
	probe.handle(JSON.stringify({ type: "result", modelUsage: { "fast-model": { contextWindow: 200_000 } } }));
	probe.handle(JSON.stringify({ type: "result", modelUsage: { "other-model": { contextWindow: 999_000 } } }));
	probe.handle(JSON.stringify({ type: "result", modelUsage: { "fast-model": { contextWindow: 200_000 } } }));
	probe.handle(JSON.stringify({ type: "result", modelUsage: { "other-model": { contextWindow: 999_000 } } }));
	assert.deepEqual(windows, [200_000], "a repeated report does not multiply the budget");
	probe.close();
	probe.handle(JSON.stringify({ contextWindow: 999_999 }));
	assert.deepEqual(windows, [200_000]);
});

test("catalog reports unknown limits for WorkBuddy CLI aliases", () => {
	const models = WORKBUDDY_CLI_FALLBACK_MODELS.map(toModelDto);
	assert(models.every((model) => model.contextWindow === null && model.maxTokens === null));
	assert(models.every((model) => model.cost === null), "CLI billing is not a dollar price");
	assert.equal(catalogLimits({ models }).size, 0);
});

function assistant(tokens: number | undefined, model = "balanced-model"): LhMessage & { role: "assistant" } {
	const message: LhMessage & { role: "assistant" } = {
		id: "cli-assistant", role: "assistant", api: "workbuddy-cli", provider: "workbuddy-cli", model,
		content: [], timestamp: 0, stopReason: "stop",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
	if (tokens !== undefined) message.cliContextWindow = tokens;
	return message;
}

test("a session report is model-scoped, survives persistence and never leaks into LLM messages", () => {
	const report = assistant(200_000);
	const window = cliContextWindowOf(JSON.parse(JSON.stringify([report])));
	assert.deepEqual(window, { model: "workbuddy-cli:balanced-model", tokens: 200_000 });
	assert(!("cliContextWindow" in toLlmMessages(asAgentMessages([report]))[0]!));
	assert.equal(report.cliContextWindow, 200_000);
	assert.equal(contextLimitForModel("workbuddy-cli:balanced-model", undefined, window), 200_000);
	assert.equal(contextLimitForModel("workbuddy-cli:deep-model", undefined, window), null);
	assert.equal(contextLimitForModel("workbuddy-cli:balanced-model", undefined, null), null);
	assert.equal(formatContextMeasurement(42_000, window?.tokens ?? null), "42k / 200k");
	assert.equal(formatContextMeasurement(42_000, null), "42k");
	const unreported = assistant(undefined);
	assert.equal(cliContextWindowOf([report, unreported]), null);
	const other = assistant(200_000, "deep-model");
	assert.deepEqual(cliContextWindowOf([report, other]), { model: "workbuddy-cli:deep-model", tokens: 200_000 }, "the latest response owns its own report");
	const foreign = assistant(200_000);
	foreign.provider = "anthropic";
	assert.equal(cliContextWindowOf([report, foreign]), null);
	const compacted: LhMessage = { id: "compact", role: "custom", customType: "compaction", content: "summary", display: false, details: {}, timestamp: 1 };
	assert.equal(cliContextWindowOf([report, compacted]), null);
	assert.equal(cliContextWindowOf([]), null);
	const invalid = assistant(-1);
	assert.equal(cliContextWindowOf([invalid]), null);
	assert.deepEqual(assistant(0).usage.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
});
