/**
 * S4 reuse: held child registry, compatibility gates, failure reporting.
 * Synthetic CLI + synthetic MCP; no account, no inference, no quota.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";

import type { AssistantMessageEvent, AssistantMessageEventStream, Message } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Type } from "typebox";

import {
	addWorkBuddyLiveProcess,
	getWorkBuddyLiveProcess,
	removeWorkBuddyLiveProcess,
	WORKBUDDY_LIVE_PROCESS_IDLE_TIMEOUT_MS,
	type WorkBuddyLiveProcess,
} from "../src/agent/workbuddy-cli/live-processes.ts";
import { configurationForWorkBuddyReuse, conversationForWorkBuddyReuse } from "../src/agent/workbuddy-cli/reuse-context.ts";
import { createWorkBuddyStreamFunction } from "../src/agent/workbuddy-cli/stream.ts";
import { WORKBUDDY_CLI_FALLBACK_MODELS } from "../src/agent/workbuddy-cli/provider.ts";
import { MCP_IDENTITY_ERROR } from "../src/agent/workbuddy-cli/tool-bridge.ts";
import { workbuddyLiveProcessIdleTimeoutMs } from "../src/agent/workbuddy-cli/live-processes.ts";

const FAKE_CLI = fileURLToPath(new URL("./fixtures/workbuddy-cli/fake-workbuddy.mjs", import.meta.url));
const MODEL = WORKBUDDY_CLI_FALLBACK_MODELS[0]!;
const OTHER_MODEL = WORKBUDDY_CLI_FALLBACK_MODELS[1]!;
const READ_TOOL = { name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) };
const SESSION = "reuse-session";

const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const ev = {
	start: (messageId = "msg_1") => JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: messageId, usage: {} } } }),
	toolStart: (id: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "mcp__learnharness__read" } } }),
	toolInput: (json: string) => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: json } } }),
	blockStop: () => JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }),
	delta: (reason: string) => JSON.stringify({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: reason }, usage: {} } }),
	stop: () => JSON.stringify({ type: "stream_event", event: { type: "message_stop" } }),
};
const toolScenario = [ev.start("msg_1"), ev.toolStart("tu_1"), ev.toolInput('{"path":"/x"}'), ev.blockStop(), ev.delta("tool_use"), ev.stop(), '{"fake":"hold"}'];

function fakeProcess(owner: symbol, sessionId: string | undefined, kill: () => void = () => {}): WorkBuddyLiveProcess {
	return { owner, sessionId, toolCallIds: ["tu_1"], kill };
}

test("held child matches owner/session/tool ids and expires after ten idle minutes", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const owner = Symbol("owner");
	let kills = 0;
	const process = fakeProcess(owner, SESSION, () => { kills++; });
	addWorkBuddyLiveProcess(process);
	assert.equal(WORKBUDDY_LIVE_PROCESS_IDLE_TIMEOUT_MS, 600_000);
	assert.equal(getWorkBuddyLiveProcess(["tu_1"], owner, SESSION), process);
	assert.equal(getWorkBuddyLiveProcess([], owner, SESSION), null);
	assert.equal(getWorkBuddyLiveProcess(["tu_1"], Symbol("other"), SESSION), null);
	assert.equal(getWorkBuddyLiveProcess(["tu_1"], owner, "other"), null);
	assert.equal(getWorkBuddyLiveProcess(["other"], owner, SESSION), null);
	t.mock.timers.tick(599_999);
	assert.equal(kills, 0);
	t.mock.timers.tick(1);
	assert.equal(kills, 1);
	assert.equal(getWorkBuddyLiveProcess(["tu_1"], owner, SESSION), null);
	const second = fakeProcess(owner, SESSION);
	addWorkBuddyLiveProcess(second);
	removeWorkBuddyLiveProcess(second);
	t.mock.timers.tick(600_000);
	assert.equal(getWorkBuddyLiveProcess(["tu_1"], owner, SESSION), null);
});

test("reuse configuration covers model-visible history, model, effort, prompt and tools", () => {
	const base = normalizeContext({
		systemPrompt: "Teach TCP.",
		messages: [{ role: "user", content: "hi", timestamp: 0 }],
		tools: [READ_TOOL],
	}) as unknown as { messages: Message[] };
	const config = configurationForWorkBuddyReuse(MODEL, base.messages, "medium");
	assert.deepEqual(config, configurationForWorkBuddyReuse(MODEL, base.messages, "medium"));
	assert.notDeepEqual(config, configurationForWorkBuddyReuse(OTHER_MODEL, base.messages, "medium"));
	assert.notDeepEqual(config, configurationForWorkBuddyReuse(MODEL, base.messages, "high"));
	const changed = normalizeContext({
		systemPrompt: "Teach TLS.",
		messages: [{ role: "user", content: "hi", timestamp: 0 }],
		tools: [READ_TOOL],
	}) as unknown as { messages: Message[] };
	assert.notDeepEqual(config, configurationForWorkBuddyReuse(MODEL, changed.messages, "medium"));
	const conversation = conversationForWorkBuddyReuse([
		{ role: "system", content: "ignored", timestamp: 0 },
		{ role: "user", content: "hi", timestamp: 123 },
		{ role: "assistant", content: [], api: "workbuddy-cli", provider: "workbuddy-cli", model: "balanced-model", usage: zeroUsage, stopReason: "stop", timestamp: 456 },
	] as unknown as Message[]);
	assert.equal(conversation.length, 2, "system messages are not model-visible reuse state");
});

type Harness = {
	ask: (options?: { sessionId?: string; signal?: AbortSignal }) => AssistantMessageEventStream;
	resume: (options?: { sessionId?: string; signal?: AbortSignal }, model?: typeof MODEL) => AssistantMessageEventStream;
	configUrl: () => string;
	configAuth: () => string;
	calls: () => number;
};

function startHarness(t: TestContext): Harness {
	const dir = mkdtempSync(join(tmpdir(), "workbuddy-reuse-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const scenarioFile = join(dir, "scenario.jsonl");
	writeFileSync(scenarioFile, `${toolScenario.join("\n")}\n`);
	let config: { url: string; auth: string } | undefined;
	const children: ChildProcessWithoutNullStreams[] = [];
	const streamFn = createWorkBuddyStreamFunction(((args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => {
		const mcpIdx = args.indexOf("--mcp-config");
		const cfg = JSON.parse(readFileSync(args[mcpIdx + 1]!, "utf8")) as {
			mcpServers: Record<string, { url: string; headers: { Authorization: string } }>
		};
		const server = cfg.mcpServers.learnharness!;
		config = { url: server.url, auth: server.headers.Authorization };
		const child = spawn(process.execPath, [FAKE_CLI, ...args], {
			cwd: opts.cwd, env: { ...opts.env, FAKE_CLI_SCENARIO: scenarioFile }, stdio: ["pipe", "pipe", "pipe"],
		}) as ChildProcessWithoutNullStreams;
		children.push(child);
		t.after(() => child.kill("SIGKILL"));
		return child;
	}) as never);
	const question = normalizeContext({
		systemPrompt: "You are a tutor.",
		messages: [{ role: "user", content: "read a file", timestamp: 0 }],
		tools: [READ_TOOL],
	});
	const continued = normalizeContext({
		systemPrompt: "You are a tutor.",
		messages: [
			{ role: "user", content: "read a file", timestamp: 0 },
			{ role: "assistant", content: [{ type: "toolCall", id: "tu_1", name: "read", arguments: { path: "/x" } }],
				api: "workbuddy-cli", provider: "workbuddy-cli", model: MODEL.id, usage: zeroUsage, stopReason: "toolUse", timestamp: 1 },
			{ role: "toolResult", toolCallId: "tu_1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 },
		],
		tools: [READ_TOOL],
	});
	return {
		ask: (options) => streamFn(MODEL, question, options as never),
		resume: (options, model = MODEL) => streamFn(model, continued, options as never),
		configUrl: () => config?.url ?? "",
		configAuth: () => config?.auth ?? "",
		calls: () => children.length,
	};
}

async function connect(configUrl: () => string, configAuth: () => string): Promise<Client> {
	for (let i = 0; i < 100 && !configUrl(); i++) await new Promise((r) => setTimeout(r, 20));
	const transport = new StreamableHTTPClientTransport(new URL(configUrl()), { requestInit: { headers: { Authorization: configAuth() } } });
	const client = new Client({ name: "reuse-test", version: "0" });
	await client.connect(transport);
	return client;
}

async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

async function admitOnce(harness: Harness, t: TestContext): Promise<Client> {
	const stream = harness.ask({ sessionId: SESSION });
	const client = await connect(harness.configUrl, harness.configAuth);
	t.after(() => client.close());
	client.callTool({ name: "read", arguments: { path: "/x" }, _meta: { "workbuddy.ai/messageId": "msg_1" } }).catch(() => {});
	const events = await collect(stream);
	assert.equal(events.filter((event) => event.type === "toolcall_end").length, 1);
	return client;
}

test("compatible continuation reuses the held child and surfaces no error", async (t) => {
	const harness = startHarness(t);
	await admitOnce(harness, t);
	assert.equal(harness.calls(), 1);
	const second = harness.resume({ sessionId: SESSION });
	const seen: AssistantMessageEvent[] = [];
	void (async () => { for await (const event of second) seen.push(event); })();
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(harness.calls(), 1, "a compatible continuation must not spawn another CLI process");
	assert(!seen.some((event) => event.type === "error"));
});

test("configuration change retires the held child and starts a fresh process", async (t) => {
	const harness = startHarness(t);
	await admitOnce(harness, t);
	assert.equal(harness.calls(), 1);
	const changed = harness.resume({ sessionId: SESSION }, OTHER_MODEL);
	void (async () => { for await (const _event of changed) { /* held synthetic CLI stays open */ } })();
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(harness.calls(), 2, "a changed model must start a new CLI process");
});

test("idle expiry retires the held child before a later continuation", async (t) => {
	const original = workbuddyLiveProcessIdleTimeoutMs.current;
	workbuddyLiveProcessIdleTimeoutMs.current = 60;
	t.after(() => { workbuddyLiveProcessIdleTimeoutMs.current = original; });
	const harness = startHarness(t);
	await admitOnce(harness, t);
	await new Promise((resolve) => setTimeout(resolve, 120));
	const later = harness.resume({ sessionId: SESSION });
	void (async () => { for await (const _event of later) { /* held synthetic CLI stays open */ } })();
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(harness.calls(), 2, "an expired child cannot be reused");
});

test("a late compatibility failure is reported to the continuation, never hidden by replay", async (t) => {
	const harness = startHarness(t);
	const client = await admitOnce(harness, t);
	// Duplicate identity is rejected by the bridge after this turn was admitted.
	// The next compatible turn must surface the failure instead of replaying.
	client.callTool({ name: "read", arguments: { path: "/x" }, _meta: { "workbuddy.ai/messageId": "msg_1" } }).catch(() => {});
	await new Promise((resolve) => setTimeout(resolve, 100));
	const events = await collect(harness.resume({ sessionId: SESSION }));
	const error = events.find((event) => event.type === "error") as { error?: { errorMessage?: string } } | undefined;
	assert.match(error?.error?.errorMessage ?? "", new RegExp(MCP_IDENTITY_ERROR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});
