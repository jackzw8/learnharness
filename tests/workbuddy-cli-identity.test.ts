import assert from "node:assert/strict";
import test from "node:test";
import { parseCliLine } from "../src/agent/workbuddy-cli/cli-events.ts";
import { DEFAULT_IDENTITY_KEY, WORKBUDDY_IDENTITY_KEY } from "../src/agent/workbuddy-cli/tool-bridge.ts";

test("D10 route A uses the CLI-generated message id as the real WorkBuddy identity", () => {
	assert.equal(WORKBUDDY_IDENTITY_KEY, "workbuddy.ai/messageId");
	assert.equal(DEFAULT_IDENTITY_KEY, "workbuddy/toolUseId", "legacy/synthetic bridge key stays injectable");
});

test("stream_event message_start carries the CLI message id for triple matching", () => {
	const event = parseCliLine(JSON.stringify({
		type: "stream_event",
		event: { type: "message_start", message: { id: "01a20da998d574e28757a9dfa33b8192", usage: { input_tokens: 1 } } },
	}));
	assert.deepEqual(event, { type: "messageStart", messageId: "01a20da998d574e28757a9dfa33b8192", usage: { input: 1 } });
});
