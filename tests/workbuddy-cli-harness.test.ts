/**
 * WorkBuddy CLI registered provider driven through the real chat handler.
 * A synthetic CLI supplies one text turn; opt-in is checked at admission and
 * switching it off mid-turn must not interrupt an already admitted process.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test, { after, type TestContext } from "node:test";

import type { PiEngine } from "../src/agent/models.ts";
import type { RunWorkBuddyCli } from "../src/agent/workbuddy-cli/stream.ts";

const testData = mkdtempSync(join(tmpdir(), "lh-workbuddy-harness-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));
const { PATHS, SETTINGS_FILE } = await import("../config.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { WORKBUDDY_CLI_FALLBACK_MODELS } = await import("../src/agent/workbuddy-cli/provider.ts");
const { createWorkBuddyStreamFunction } = await import("../src/agent/workbuddy-cli/stream.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { isTurnRunning } = await import("../src/server/turn-liveness.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { chatStore } = await import("../src/store/chats.ts");

const FAKE_CLI = fileURLToPath(new URL("./fixtures/workbuddy-cli/fake-workbuddy.mjs", import.meta.url));
const TEXT_FIXTURE = fileURLToPath(new URL("./fixtures/workbuddy-cli/text.jsonl", import.meta.url));
const TURN_TIMEOUT_MS = 8000;

type FakeRun = { run: RunWorkBuddyCli; children: ChildProcessWithoutNullStreams[] };

function createFakeRun(t: TestContext, scenarios: string[][]): FakeRun {
	const settings = readSettings();
	writeSettings({ ...(settings ?? { version: 1 }), workbuddyCli: { enabled: true } });
	t.after(() => { if (settings) writeSettings(settings); else rmSync(SETTINGS_FILE, { force: true }); });
	const dir = mkdtempSync(join(tmpdir(), "workbuddy-cli-harness-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// Presence marker only; the injected fake-CLI seam performs all work.
	writeFileSync(join(dir, process.platform === "win32" ? "codebuddy.exe" : "codebuddy"), "", { mode: 0o755 });
	const savedPath = process.env.PATH;
	process.env.PATH = `${dir}${delimiter}${savedPath ?? ""}`;
	t.after(() => { if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath; });

	const children: ChildProcessWithoutNullStreams[] = [];
	const run: RunWorkBuddyCli = (args, options) => {
		const scenario = scenarios[children.length];
		assert.ok(scenario, `unexpected spawn #${children.length + 1}`);
		const scenarioFile = join(dir, `scenario-${children.length}.jsonl`);
		writeFileSync(scenarioFile, `${scenario.join("\n")}\n`);
		const child = spawn(process.execPath, [FAKE_CLI, ...args], {
			cwd: options.cwd,
			env: { ...options.env, FAKE_CLI_SCENARIO: scenarioFile },
			stdio: ["pipe", "pipe", "pipe", "ipc"],
		}) as ChildProcessWithoutNullStreams;
		t.after(() => child.kill("SIGKILL"));
		children.push(child);
		return child;
	};
	return { run, children };
}

function createWorkBuddyChat(t: TestContext): string {
	const chat = chatStore.createChat("WorkBuddy CLI: registered provider");
	chatStore.saveSettings(chat.id, { model: { provider: "workbuddy-cli", id: "balanced-model" } });
	t.after(() => unlinkSync(join(PATHS.chats, `${chat.id}.json`)));
	return chat.id;
}

function createAgentFactory(fakeRun: FakeRun): Parameters<typeof handleChatRequest>[1] {
	const model = WORKBUDDY_CLI_FALLBACK_MODELS[0]!;
	const engine: PiEngine = { model, streamFn: createWorkBuddyStreamFunction(fakeRun.run) };
	return (options) => createTeacherAgent(undefined, { engine, chatId: options.chatId, messages: options.messages });
}

function textScenario(): string[] {
	return [JSON.stringify({ fake: "checkpoint" }), JSON.stringify({ fake: "wait-for-message" }),
		...readFileSync(TEXT_FIXTURE, "utf8").trim().split("\n")];
}

function getLastAssistantText(chatId: string): string {
	const messages = chatStore.getChat(chatId)?.messages ?? [];
	const assistant = messages.findLast((message) => message.role === "assistant");
	assert.ok(assistant?.role === "assistant");
	return assistant.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

test("disabled opt-in refuses a saved CLI chat before write-ahead or agent creation", async (t) => {
	const fakeRun = createFakeRun(t, [textScenario()]);
	const chatId = createWorkBuddyChat(t);
	writeSettings({ ...(readSettings() ?? { version: 1 }), workbuddyCli: { enabled: false } });
	const before = chatStore.getChat(chatId)!.messages;
	const response = await handleChatRequest(new Request("http://test/api/chat", { method: "POST", headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input: { type: "text", text: "must not start" } }) }), () => assert.fail("disabled work must not build an agent"));
	assert.equal(response.status, 503);
	assert.match((await response.json()).error, /Enable and set it up in Settings/);
	assert.equal(isTurnRunning(chatId), false); assert.equal(fakeRun.children.length, 0);
	assert.deepEqual(chatStore.getChat(chatId)!.messages, before);
	assert.deepEqual(chatStore.getChat(chatId)!.settings?.model, { provider: "workbuddy-cli", id: "balanced-model" });
});

test("enabled runs one registered-provider turn; opt-out does not interrupt that admitted process", async (t) => {
	const fakeRun = createFakeRun(t, [textScenario()]);
	const run = fakeRun.run;
	let ready!: (child: ChildProcessWithoutNullStreams) => void;
	let failed!: (error: unknown) => void;
	const checkpoint = new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => { ready = resolve; failed = reject; });
	fakeRun.run = async (args, options) => {
		const child = await run(args, options);
		assert(child);
		void once(child, "message", { signal: AbortSignal.timeout(TURN_TIMEOUT_MS) }).then(() => ready(child), failed);
		return child;
	};
	const chatId = createWorkBuddyChat(t);
	const response = await handleChatRequest(new Request("http://test/api/chat", { method: "POST", headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input: { type: "text", text: "complete this admitted fixture" } }) }), createAgentFactory(fakeRun));
	assert.equal(response.status, 200, await response.clone().text());
	const child = await checkpoint;
	const handle = runningTurn(chatId);
	assert(handle);
	const finished = new Response(handle.subscribe()).text();
	writeSettings({ ...(readSettings() ?? { version: 1 }), workbuddyCli: { enabled: false } });
	assert.equal(child.signalCode, null, "opt-out must not kill an already running process");
	await sleep(50);
	child.send("continue");
	await finished;
	assert.match(getLastAssistantText(chatId), /WorkBuddy says hello/);
	assert.equal(readSettings()?.workbuddyCli?.enabled, false);
	assert.equal(isTurnRunning(chatId), false);
	await once(child, "exit", { signal: AbortSignal.timeout(TURN_TIMEOUT_MS) });
});
