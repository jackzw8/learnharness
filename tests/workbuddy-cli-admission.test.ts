/**
 * S3 end-to-end admission (stream intent <-> authenticated MCP request).
 * A real MCP SDK client talks to the bridge while a synthetic CLI streams a
 * tool_use intent. Only a triple-matched request (identity/name/arguments)
 * produces a Pi toolcall; every mismatch fails closed.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";

import type { AssistantMessageEvent, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Type } from "typebox";

import { createWorkBuddyStreamFunction } from "../src/agent/workbuddy-cli/stream.ts";
import { WORKBUDDY_CLI_FALLBACK_MODELS } from "../src/agent/workbuddy-cli/provider.ts";

const FAKE_CLI = fileURLToPath(new URL("./fixtures/workbuddy-cli/fake-workbuddy.mjs", import.meta.url));
const MODEL = WORKBUDDY_CLI_FALLBACK_MODELS[0]!;
const READ_TOOL = { name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) };

const ev = {
	start: (messageId = "msg_1") => JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: messageId, usage: {} } } }),
	toolStart: (id: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "mcp__learnharness__read" } } }),
	toolInput: (json: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: json } } }),
	blockStop: () => JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }),
	delta: (reason: string) => JSON.stringify({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: reason }, usage: {} } }),
	stop: () => JSON.stringify({ type: "stream_event", event: { type: "message_stop" } }),
	result: (id: string) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } }),
};

type Harness = {
	stream: AssistantMessageEventStream;
	mcpConfigUrl: () => string;
	mcpConfigAuth: () => string;
	child: () => ChildProcessWithoutNullStreams | undefined;
};

/** Start a turn whose CLI streams one tool intent, and expose the bridge config. */
function startTurn(t: TestContext, scenario: string[]): Harness {
	const dir = mkdtempSync(join(tmpdir(), "workbuddy-admission-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const scenarioFile = join(dir, "scenario.jsonl");
	writeFileSync(scenarioFile, `${scenario.join("\n")}\n`);
	let config: { url: string; auth: string } | undefined;
	let child: ChildProcessWithoutNullStreams | undefined;

	const run = (args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => {
		const mcpIdx = args.indexOf("--mcp-config");
		const cfg = JSON.parse(readFileSync(args[mcpIdx + 1]!, "utf8")) as {
			mcpServers: Record<string, { url: string; headers: { Authorization: string } }>
		};
		const server = cfg.mcpServers.learnharness!;
		config = { url: server.url, auth: server.headers.Authorization };
		child = spawn(process.execPath, [FAKE_CLI, ...args], {
			cwd: opts.cwd, env: { ...opts.env, FAKE_CLI_SCENARIO: scenarioFile }, stdio: ["pipe", "pipe", "pipe"],
		}) as ChildProcessWithoutNullStreams;
		t.after(() => child?.kill("SIGKILL"));
		return child;
	};
	const streamFn = createWorkBuddyStreamFunction(run as never);
	const context = normalizeContext({
		systemPrompt: "You are a tutor.",
		messages: [{ role: "user", content: "read a file", timestamp: 0 }],
		tools: [READ_TOOL],
	});
	return {
		stream: streamFn(MODEL, context as never, undefined),
		mcpConfigUrl: () => config?.url ?? "",
		mcpConfigAuth: () => config?.auth ?? "",
		child: () => child,
	};
}

async function connect(harness: Harness, auth = harness.mcpConfigAuth()): Promise<Client> {
	// Wait until startProcess has created the bridge and written its config.
	for (let i = 0; i < 100 && !harness.mcpConfigUrl(); i++) await new Promise((r) => setTimeout(r, 20));
	// Auth may still be empty if config was captured between assignments; re-read.
	if (!auth) auth = harness.mcpConfigAuth();
	const transport = new StreamableHTTPClientTransport(new URL(harness.mcpConfigUrl()), {
		requestInit: { headers: { Authorization: auth } },
	});
	const client = new Client({ name: "admission-test", version: "0" });
	await client.connect(transport);
	return client;
}

function toolScenario(id = "tu_1", args = '{"path":"/x"}', extra: string[] = []): string[] {
	// Hold the synthetic CLI alive after message_stop so the bridge stays open
	// while the test sends its MCP request (a real CLI waits for tool results).
	return [ev.start("msg_1"), ev.toolStart(id), ev.toolInput(args), ev.blockStop(), ev.delta("tool_use"), ev.stop(), ...extra, '{"fake":"hold"}'];
}

async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const e of stream) events.push(e);
	return events;
}

test("triple-matched MCP request admits the tool call to Pi", async (t) => {
	const harness = startTurn(t, toolScenario());
	const client = await connect(harness);
	t.after(() => client.close());
	client.callTool({ name: "read", arguments: { path: "/x" }, _meta: { "workbuddy.ai/messageId": "msg_1" } }).catch(() => {});
	// The CLI holds after message_stop; the MCP call triggers admission.
	const events = await collect(harness.stream);
	assert.equal(events.filter((e) => e.type === "toolcall_end").length, 1);
	const done = events.find((e) => e.type === "done") as { message: { stopReason: string; content: { type: string }[] } };
	assert.equal(done.message.stopReason, "toolUse");
	assert.ok(done.message.content.some((c) => c.type === "toolCall"));
});

test("arguments mismatch fails closed — no tool execution", async (t) => {
	const harness = startTurn(t, toolScenario("tu_1", '{"path":"/x"}'));
	const client = await connect(harness);
	t.after(() => client.close());
	client.callTool({ name: "read", arguments: { path: "/TAMPERED" }, _meta: { "workbuddy.ai/messageId": "msg_1" } }).catch(() => {});
	const events = await collect(harness.stream);
	assert.equal(events.filter((e) => e.type === "toolcall_end").length, 0);
	assert.ok(events.some((e) => e.type === "error"), "mismatch must fail closed with an error");
});

test("identity mismatch fails closed", async (t) => {
	const harness = startTurn(t, toolScenario("tu_1", '{"path":"/x"}'));
	const client = await connect(harness);
	t.after(() => client.close());
	client.callTool({ name: "read", arguments: { path: "/x" }, _meta: { "workbuddy.ai/messageId": "different-id" } }).catch(() => {});
	const events = await collect(harness.stream);
	assert.equal(events.filter((e) => e.type === "toolcall_end").length, 0);
	assert.ok(events.some((e) => e.type === "error"));
});

test("tool_result arriving before admission fails closed", async (t) => {
	// The CLI emits tool_result for a pending intent before any MCP request arrives.
	const harness = startTurn(t, toolScenario("tu_1", '{"path":"/x"}', [ev.result("tu_1")]));
	const events = await collect(harness.stream);
	assert.equal(events.filter((e) => e.type === "toolcall_end").length, 0);
	assert.ok(events.some((e) => e.type === "error"), "early tool_result must be rejected");
});

test("duplicate ids in one stream batch fail closed", async (t) => {
	const duplicate = [
		ev.start(), ev.toolStart("dup"), ev.toolInput('{"path":"/a"}'), ev.blockStop(),
		ev.toolStart("dup"), ev.toolInput('{"path":"/b"}'), ev.blockStop(),
		ev.delta("tool_use"), ev.stop(), '{"fake":"hold"}',
	];
	const harness = startTurn(t, duplicate);
	const client = await connect(harness);
	t.after(() => client.close());
	client.callTool({ name: "read", arguments: { path: "/a" }, _meta: { "workbuddy.ai/messageId": "dup" } }).catch(() => {});
	const events = await collect(harness.stream);
	assert.equal(events.filter((e) => e.type === "toolcall_end").length, 0);
	assert.ok(events.some((e) => e.type === "error"));
});
