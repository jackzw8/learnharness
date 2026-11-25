/**
 * WorkBuddy CLI stream adapter (src/agent/workbuddy-cli/stream.ts).
 * Synthetic CLI process + synthetic ndjson; no account, no inference, no bridge.
 * G2: one tool-free turn maps to Pi chunks; unknown/truncated/invalid lines never
 * crash or miscount tokens; tool intent is recorded, not executed; args obey D3.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";

import type { AssistantMessageEvent, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { normalizeContext as normalize } from "@earendil-works/pi-ai/utils/transcript";

import type { RunWorkBuddyCli } from "../src/agent/workbuddy-cli/stream.ts";
import {
	createWorkBuddyStreamFunction,
	redactSensitive,
	toEffort,
	toWorkBuddyArgs,
	toWorkBuddyEnv,
	unwrapDeferredTool,
	withMcpToolNaming,
} from "../src/agent/workbuddy-cli/stream.ts";
import { WORKBUDDY_CLI_MODELS } from "../src/agent/workbuddy-cli/provider.ts";

const FAKE_CLI = fileURLToPath(new URL("./fixtures/workbuddy-cli/fake-workbuddy.mjs", import.meta.url));
const MODEL = WORKBUDDY_CLI_MODELS[0]!;

type RunCall = { args: string[]; env: NodeJS.ProcessEnv };

function makeRun(t: TestContext, scenario: string[]): { run: RunWorkBuddyCli; calls: RunCall[]; stderr: () => string } {
	const dir = mkdtempSync(join(tmpdir(), "workbuddy-cli-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const scenarioFile = join(dir, "scenario.jsonl");
	writeFileSync(scenarioFile, `${scenario.join("\n")}\n`);
	const calls: RunCall[] = [];
	let stderr = "";
	const run: RunWorkBuddyCli = (args, options) => {
		calls.push({ args, env: options.env });
		const child = spawn(process.execPath, [FAKE_CLI, ...args], {
			cwd: options.cwd,
			env: { ...options.env, FAKE_CLI_SCENARIO: scenarioFile },
			stdio: ["pipe", "pipe", "pipe"],
		}) as ChildProcessWithoutNullStreams;
		t.after(() => child.kill("SIGKILL"));
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => { stderr += chunk; });
		return child;
	};
	return { run, calls, stderr: () => stderr };
}

async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

function runTurn(t: TestContext, scenario: string[], signal?: AbortSignal) {
	const { run, calls, stderr } = makeRun(t, scenario);
	const streamFn = createWorkBuddyStreamFunction(run);
	const context = normalize({
		systemPrompt: "You are a tutor.",
		messages: [{ role: "user", content: "hi", timestamp: 0 }],
		tools: [],
	});
	return { stream: streamFn(MODEL, context, signal ? { signal } as never : undefined), calls, stderr };
}

const ev = {
	start: (usage: object = {}) => JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { usage } } }),
	blockStart: (index: number, type: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index, content_block: { type } } }),
	text: (index: number, text: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index, delta: { type: "text_delta", text } } }),
	blockStop: (index: number) => JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index } }),
	delta: (stopReason: string, usage: object = {}) => JSON.stringify({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: stopReason }, usage } }),
	stop: () => JSON.stringify({ type: "stream_event", event: { type: "message_stop" } }),
};

test("one tool-free turn maps to Pi text chunks and a done event", async (t) => {
	const { stream } = runTurn(t, [
		ev.start(), ev.blockStart(0, "text"), ev.text(0, "Hello "), ev.text(0, "world"), ev.blockStop(0),
		ev.delta("end_turn"), ev.stop(),
	]);
	const events = await collect(stream);
	assert.ok(events.some((e) => e.type === "text_delta"));
	const done = events.find((e) => e.type === "done");
	assert.ok(done, "expected a done event");
	const message = (done as { message: { content: { type: string; text?: string }[]; stopReason: string } }).message;
	assert.equal(message.stopReason, "stop");
	assert.equal(message.content.filter((b) => b.type === "text").map((b) => b.text).join(""), "Hello world");
});

test("usage is taken from message events, not doubled by usage_update snapshots", async (t) => {
	const usage = { input_tokens: 10, output_tokens: 5 };
	const { stream } = runTurn(t, [
		ev.start(usage),
		JSON.stringify({ type: "system", subtype: "usage_update", usage: { input_tokens: 10, output_tokens: 5 } }),
		ev.blockStart(0, "text"), ev.text(0, "ok"), ev.blockStop(0),
		ev.delta("end_turn"), ev.stop(),
	]);
	const events = await collect(stream);
	const done = events.find((e) => e.type === "done") as { message: { usage: { input: number; output: number } } };
	assert.equal(done.message.usage.input, 10);
	assert.equal(done.message.usage.output, 5);
});

test("unknown, truncated and invalid lines do not crash or miscount tokens", async (t) => {
	const { stream } = runTurn(t, [
		ev.start({ input_tokens: 7 }),
		JSON.stringify({ type: "system", subtype: "task_started", task_id: "t1" }),
		JSON.stringify({ type: "control_response", subtype: "initialize", account: { token: "secret" } }),
		'{"type":"stream_event","event":{"type":"mess', // truncated JSON
		"not json at all",
		ev.blockStart(0, "text"), ev.text(0, "safe"), ev.blockStop(0),
		ev.delta("end_turn"), ev.stop(),
	]);
	const events = await collect(stream);
	const done = events.find((e) => e.type === "done") as { message: { usage: { input: number }; stopReason: string } };
	assert.ok(done);
	assert.equal(done.message.stopReason, "stop");
	assert.equal(done.message.usage.input, 7);
});

test("tool_use intent stays pending (no stdout-only execution) until aborted", async (t) => {
	const controller = new AbortController();
	const { stream } = runTurn(t, [
		ev.start(),
		JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "mcp__learnharness__read" } } }),
		JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"/x"}' } } }),
		ev.blockStop(0), ev.delta("tool_use"), ev.stop(),
	], controller.signal);

	// With no matching authenticated MCP request, the turn must not emit a
	// toolcall or finish — only cancellation ends it. Abort once the scenario
	// has been replayed (the CLI closes its stdout after message_stop).
	const eventsPromise = collect(stream);
	await new Promise((resolve) => setTimeout(resolve, 300));
	controller.abort();
	const events = await eventsPromise;

	assert.equal(events.filter((e) => e.type === "toolcall_end").length, 0, "no tool execution without admission");
	assert.ok(events.some((e) => e.type === "error"), "abort ends the pending turn as an error");
});

test("unwrapDeferredTool unwraps a valid learnharness wrapper", () => {
	const real = unwrapDeferredTool({ toolName: "mcp__learnharness__ask_user_question", params: { question: "why?", options: [] } });
	assert.deepEqual(real, { name: "ask_user_question", arguments: { question: "why?", options: [] } });
});

test("unwrapDeferredTool fails closed on foreign, bare, or malformed wrappers", () => {
	// Another MCP server's tool must never be admitted through our bridge.
	assert.equal(unwrapDeferredTool({ toolName: "mcp__other__read", params: {} }), null);
	// A bare harness name is not a deferred wrapper.
	assert.equal(unwrapDeferredTool({ toolName: "ask_user_question", params: {} }), null);
	// Missing / non-object params.
	assert.equal(unwrapDeferredTool({ toolName: "mcp__learnharness__probe" }), null);
	assert.equal(unwrapDeferredTool({ toolName: "mcp__learnharness__probe", params: "nope" }), null);
	assert.equal(unwrapDeferredTool({ toolName: "mcp__learnharness__probe", params: [] }), null);
	// Non-object wrapper.
	assert.equal(unwrapDeferredTool(null), null);
	assert.equal(unwrapDeferredTool("mcp__learnharness__probe"), null);
});

test("DeferExecuteTool wrapper becomes a pending intent; ToolSearch is skipped", async (t) => {
	const controller = new AbortController();
	const toolStart = (id: string, name: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id, name } } });
	const { stream } = runTurn(t, [
		// A ToolSearch discovery event (CLI-internal) must be ignored cleanly.
		ev.start(),
		toolStart("search_1", "ToolSearch"),
		JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"queries":["probe"]}' } } }),
		ev.blockStop(2), ev.delta("tool_use"), ev.stop(),
		// Then the DeferExecuteTool wrapper carrying the real harness call.
		ev.start(),
		toolStart("defer_1", "DeferExecuteTool"),
		JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"toolName":"mcp__learnharness__probe","params":{"topic":"x"}}' } } }),
		ev.blockStop(2), ev.delta("tool_use"), ev.stop(),
	], controller.signal);

	const eventsPromise = collect(stream);
	await new Promise((resolve) => setTimeout(resolve, 300));
	controller.abort();
	const events = await eventsPromise;

	// No unsupported-native-call error: ToolSearch skipped and wrapper accepted.
	const err = events.find((e) => e.type === "error") as Extract<AssistantMessageEvent, { type: "error" }> | undefined;
	if (err) assert.doesNotMatch(err.error.errorMessage ?? "", /unsupported native tool call|malformed deferred tool call/);
	// No execution without an authenticated bridge call (fail closed), even though
	// a valid wrapper was seen.
	assert.equal(events.filter((e) => e.type === "toolcall_end").length, 0);
});

test("stderr with secrets is redacted before logging", () => {
	const raw = 'initialize {"token":"abc.secret.jwt","enterprise_id":"ent-42","email":"a@b.com"} Bearer xyz123';
	const redacted = redactSensitive(raw);
	assert.doesNotMatch(redacted, /abc\.secret\.jwt|ent-42|a@b\.com|xyz123/);
	assert.match(redacted, /redacted/);
});

test("startup args obey the D3 contract and never set the sandbox full-pass flag", () => {
	const args = toWorkBuddyArgs({ model: "hy4std", effort: "high", systemPromptFile: "/p.md", mcpConfigFile: "/m.json", disallowedTools: ["Bash"] });
	assert.equal(args[0], "-p");
	assert.ok(args.includes("--output-format") && args.includes("stream-json"));
	assert.ok(args.includes("--input-format"));
	assert.ok(args.includes("--include-partial-messages"));
	assert.equal(args[args.indexOf("--model") + 1], "hy4std");
	assert.equal(args[args.indexOf("--effort") + 1], "high");
	assert.equal(args[args.indexOf("--system-prompt-file") + 1], "/p.md");
	assert.ok(args.includes("--tools"));
	// MCP tools are deferred: allow only the two bootstrap tools so the model
	// can discover/call harness tools while built-ins (Bash/Write/Edit) stay shut.
	assert.equal(args[args.indexOf("--tools") + 1], "ToolSearch,DeferExecuteTool");
	assert.ok(args.includes("--strict-mcp-config"));
	assert.ok(args.includes("--mcp-config"));
	assert.ok(args.includes("--no-session-persistence"));
	assert.ok(args.includes("-y"));
	assert.ok(!args.includes("CODEBUDDY_IS_SANDBOX=1"));
	assert.ok(!args.includes("--permission-prompts"));
});

test("env disables background tasks and never enables sandbox full pass", () => {
	const env = toWorkBuddyEnv();
	assert.equal(env.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS, "1");
	assert.equal(env.CODEBUDDY_IS_SANDBOX, undefined);
});

test("effort maps to cbc levels", () => {
	assert.equal(toEffort(undefined), "medium");
	assert.equal(toEffort("minimal"), "minimal");
	assert.equal(toEffort("max"), "max");
});

test("withMcpToolNaming states the real prefixed tool names when tools exist", () => {
	const out = withMcpToolNaming("You are a prober.", 3);
	assert.ok(out.startsWith("You are a prober."), "keeps the original prompt");
	assert.match(out, /mcp__learnharness__<tool>/, "documents the prefix shape");
	assert.match(out, /mcp__learnharness__ask_user_question/, "gives a concrete example");
	assert.match(out, /do not write tool calls as text/i, "forbids the text-call fallback");
});

test("withMcpToolNaming leaves tool-free turns untouched", () => {
	assert.equal(withMcpToolNaming("You are a prober.", 0), "You are a prober.");
});
