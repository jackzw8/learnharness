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
	matchAdmissions,
	matchOrphanCalls,
	needsAdmissionGrace,
	redactSensitive,
	toEffort,
	toWorkBuddyArgs,
	toWorkBuddyEnv,
	withMcpToolNaming,
} from "../src/agent/workbuddy-cli/stream.ts";
import { WORKBUDDY_CLI_FALLBACK_MODELS } from "../src/agent/workbuddy-cli/provider.ts";

const FAKE_CLI = fileURLToPath(new URL("./fixtures/workbuddy-cli/fake-workbuddy.mjs", import.meta.url));
const MODEL = WORKBUDDY_CLI_FALLBACK_MODELS[0]!;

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

test("a trailing end_turn delta cannot erase a pending tool_use intent", async (t) => {
	const controller = new AbortController();
	const { stream } = runTurn(t, [
		ev.start(),
		JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_2", name: "mcp__learnharness__read" } } }),
		JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"/x"}' } } }),
		ev.blockStop(0),
		// Real CLI sequence: tool_use first, then a second end_turn delta.
		ev.delta("tool_use"), ev.delta("end_turn"), ev.stop(),
	], controller.signal);

	const eventsPromise = collect(stream);
	await new Promise((resolve) => setTimeout(resolve, 300));
	controller.abort();
	const events = await eventsPromise;

	assert.equal(events.filter((e) => e.type === "toolcall_end").length, 0, "still no execution without admission");
	assert.ok(events.some((e) => e.type === "error"), "turn stayed pending and only abort ended it");
});

test("matchAdmissions pairs multiple tools sharing one message identity, by arguments", () => {
	// Two tool calls in one assistant message share the same CLI messageId.
	const intents = [
		{ type: "toolCall" as const, id: "tu_a", name: "list_sessions", arguments: {} },
		{ type: "toolCall" as const, id: "tu_b", name: "quiz", arguments: { topic: "x" } },
	] as Parameters<typeof matchAdmissions>[1];
	const identity = (_id: string) => "msg-1";
	const calls = [
		{ id: "msg-1", name: "quiz", arguments: { topic: "x" } },
		{ id: "msg-1", name: "list_sessions", arguments: {} },
	] as Parameters<typeof matchAdmissions>[0];
	const matched = matchAdmissions(calls, intents, identity);
	assert.ok(matched);
	// Paired by arguments (identity alone is ambiguous), each intent once.
	assert.deepEqual(matched.map((m) => m.intent.id), ["tu_b", "tu_a"]);
	assert.deepEqual(matched.map((m) => m.call.name), ["quiz", "list_sessions"]);
});

test("multi-tool batch waits for late MCP calls, but a timeout admits the partial batch", () => {
	// Captured regression (2026-11-26): one message streamed list_sessions + ls,
	// but their MCP calls reached the bridge 98ms apart. Admitting on the first
	// call cleared sourceCalls, stranding ls -> CLI waited forever, turns=0.
	// Wait while the batch is still arriving; force (grace timeout) ends the wait.
	assert.equal(needsAdmissionGrace(1, 2, false), true, "first of two calls waits for its sibling");
	assert.equal(needsAdmissionGrace(2, 2, false), false, "both calls present -> admit together");
	assert.equal(needsAdmissionGrace(1, 2, true), false, "timeout admits the partial batch");
	assert.equal(needsAdmissionGrace(1, 1, false), false, "single-tool turn never waits");
	assert.equal(needsAdmissionGrace(0, 2, false), false, "no pending call is the caller's early return");
	// A batch where only one intent ever routes through the bridge must not be
	// blocked forever: the timeout (force) always breaks the grace wait.
	assert.equal(needsAdmissionGrace(1, 3, true), false, "forced admit of abandoned intents");
});

test("matchAdmissions uses the authenticated call name even if stdout renamed it", () => {
	// Captured quirk: stdout tool_use name `ls`, MCP call name `list_sessions`.
	const intents = [{ type: "toolCall" as const, id: "tu_1", name: "ls", arguments: {} }];
	const matched = matchAdmissions(
		[{ id: "msg-1", name: "list_sessions", arguments: {} }],
		intents,
		() => "msg-1",
	);
	assert.ok(matched);
	// The admitted tool name is the AUTHENTICATED call's, not stdout's display name.
	assert.equal(matched[0]!.intent.name, "list_sessions");
	assert.equal(matched[0]!.intent.id, "tu_1");
});

test("matchAdmissions pairs by name+args when the CLI message id matches nothing", () => {
	// Captured from a real turn: the parked call carried a fresh message id that
	// no streamed intent had, but name+args were identical.
	const intents = [{ type: "toolCall" as const, id: "call_01_x", name: "ls", arguments: {} }];
	const matched = matchAdmissions(
		[{ id: "01a21604688276a5a0da6a83874079c0", name: "ls", arguments: {} }],
		intents,
		() => "some-other-message-id",
	);
	assert.ok(matched, "an exact name+args match is sufficient");
	assert.equal(matched[0]!.intent.id, "call_01_x");
	assert.equal(matched[0]!.intent.name, "ls"); // authenticated call's name
});

test("orphan MCP calls (CLI retry with no stdout intent) are admitted from the call itself", () => {
	// Captured 2026-11-26: a probe intent with a missing required field was
	// rejected and echoed as a tool_result; 3.3s later the CLI sent a corrected
	// MCP call directly, with NO streamed tool_use intent for it. The bridge has
	// already authenticated the call and checked the tool name, so the call's own
	// name/args are authoritative.
	const pending = [{ id: "msg-retry", name: "probe", arguments: { question: "q", correctAnswer: "a" } }] as Parameters<typeof matchOrphanCalls>[0];
	const matched = matchOrphanCalls(pending);
	assert.equal(matched.length, 1);
	assert.equal(matched[0]!.intent.id, "msg-retry");
	assert.equal(matched[0]!.intent.name, "probe");
	assert.deepEqual(matched[0]!.intent.arguments, { question: "q", correctAnswer: "a" });
	assert.equal(matched[0]!.call, pending[0], "the authenticated call object is preserved");
	// Multiple orphan calls are each paired independently.
	assert.equal(matchOrphanCalls([
		{ id: "m1", name: "probe", arguments: { q: 1 } },
		{ id: "m1", name: "recall", arguments: { q: 2 } },
	]).length, 2);
});

test("matchAdmissions fails closed on altered arguments, gaps, or reuse", () => {
	const intents = [
		{ type: "toolCall" as const, id: "tu_a", name: "probe", arguments: { topic: "x" } },
		{ type: "toolCall" as const, id: "tu_b", name: "probe", arguments: { topic: "y" } },
	];
	const identity = (_id: string) => "msg-1";
	const ok = matchAdmissions([
		{ id: "msg-1", name: "probe", arguments: { topic: "y" } },
		{ id: "msg-1", name: "probe", arguments: { topic: "x" } },
	], intents, identity);
	assert.ok(ok);
	assert.deepEqual(ok.map((m) => m.intent.id), ["tu_b", "tu_a"]);

	// A forged call with altered arguments fails the whole batch.
	assert.equal(matchAdmissions([
		{ id: "msg-1", name: "probe", arguments: { topic: "x" } },
		{ id: "msg-1", name: "probe", arguments: { topic: "forged" } },
	], intents, identity), null);
	// A different identity is tolerated when name+args match exactly (the bridge
	// authenticates the call); but a different identity AND payload fails closed.
	assert.equal(matchAdmissions([
		{ id: "msg-2", name: "probe", arguments: { topic: "unknown" } },
	], intents, identity), null);
	// Two calls cannot consume a single intent.
	assert.equal(matchAdmissions([
		{ id: "msg-1", name: "probe", arguments: { topic: "x" } },
		{ id: "msg-1", name: "probe", arguments: { topic: "x" } },
	], intents, identity), null);
});

test("tool blocks missing their own content_block_stop still become intents", async (t) => {
	const controller = new AbortController();
	const start = (index: number, id: string, name: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index, content_block: { type: "tool_use", id, name } } });
	const delta = (index: number, json: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json } } });
	const blockStop = (index: number) => JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index } });
	const { stream } = runTurn(t, [
		ev.start(),
		// Real CLI quirk: consecutive tools share index 2 and only one gets a stop.
		start(2, "tu_a", "mcp__learnharness__list_sessions"), delta(2, "{}"),
		start(2, "tu_b", "mcp__learnharness__ls"), delta(2, '{"path":"/x"}'),
		blockStop(2),
		ev.delta("tool_use"), ev.delta("end_turn"), ev.stop(),
	], controller.signal);

	const eventsPromise = collect(stream);
	await new Promise((resolve) => setTimeout(resolve, 300));
	controller.abort();
	const events = await eventsPromise;

	// Both intents are known, so the batch is valid and stays pending; an
	// "invalid tool batch" failure would mean the second call was dropped.
	const messages = events.filter((e) => e.type === "error").map((e) => (e as Extract<AssistantMessageEvent, { type: "error" }>).error.errorMessage ?? "");
	assert.ok(!messages.some((m) => /invalid tool batch|Unexpected non-whitespace|Invalid arguments/i.test(m)), `unexpected: ${messages.join(" | ")}`);
	assert.equal(events.filter((e) => e.type === "toolcall_end").length, 0, "nothing executes without admission");
});

test("a restarted argument stream is not concatenated into {}{}", async (t) => {
	const controller = new AbortController();
	const start = (id: string, name: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id, name } } });
	const delta = (json: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: json } } });
	const { stream } = runTurn(t, [
		ev.start(),
		start("tu_1", "mcp__learnharness__list_sessions"),
		// The CLI re-emits the same call from the top: `{}` twice would parse as `{}{}`.
		delta("{}"),
		delta("{}"),
		ev.blockStop(2), ev.delta("tool_use"), ev.stop(),
	], controller.signal);

	const eventsPromise = collect(stream);
	await new Promise((resolve) => setTimeout(resolve, 300));
	controller.abort();
	const events = await eventsPromise;
	// No argument-parse failure surfaced: the batch stayed one valid object.
	const errors = events.filter((e) => e.type === "error").map((e) => (e as Extract<AssistantMessageEvent, { type: "error" }>).error.errorMessage ?? "");
	assert.ok(!errors.some((m) => /Invalid arguments|Unexpected non-whitespace|malformed/i.test(m)), `unexpected argument failure: ${errors.join(" | ")}`);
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
	// MCP tools are exposed directly (defer loading disabled in env), so all
	// built-ins stay shut: no Bash/Write/Edit and no ToolSearch meta-tool.
	assert.equal(args[args.indexOf("--tools") + 1], "");
	assert.ok(args.includes("--strict-mcp-config"));
	assert.ok(args.includes("--mcp-config"));
	assert.ok(args.includes("--no-session-persistence"));
	assert.ok(args.includes("-y"));
	assert.ok(!args.includes("CODEBUDDY_IS_SANDBOX=1"));
	assert.ok(!args.includes("--permission-prompts"));
});

test("env disables background tasks and defers nothing, never enables sandbox full pass", () => {
	const env = toWorkBuddyEnv();
	assert.equal(env.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS, "1");
	// MCP tools must stay in the model's tools array; defer loading makes the
	// CLI hide them behind ToolSearch/DeferExecuteTool across internal turns,
	// which the held-process reads as end_turn and kills before the real call.
	assert.equal(env.CODEBUDDY_DEFER_TOOL_LOADING, "false");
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
