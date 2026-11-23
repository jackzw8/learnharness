/**
 * S4 transcript replay: labelled text, image preservation, no --resume.
 * The persisted LearnHarness transcript stays authoritative; CLI saved
 * sessions are never used or resumed.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { AssistantMessage, Message, SystemMessage, Tool, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";

import { toCliInput, toStreamJsonLine } from "../src/agent/workbuddy-cli/transcript.ts";
import { toWorkBuddyArgs } from "../src/agent/workbuddy-cli/stream.ts";

const READ_TOOL: Tool = { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } };
const WRITE_TOOL: Tool = { name: "write", description: "Write a file", parameters: { type: "object", properties: {} } };

function system(fields: Partial<SystemMessage>): SystemMessage {
	return { role: "system", content: "", timestamp: 0, ...fields };
}
function user(content: UserMessage["content"]): UserMessage {
	return { role: "user", content, timestamp: 0 };
}
function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant", content, api: "workbuddy-cli", provider: "workbuddy-cli", model: "balanced-model",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop", timestamp: 0,
	};
}
function toolResult(toolName: string, content: ToolResultMessage["content"], isError = false): ToolResultMessage {
	return { role: "toolResult", toolCallId: `${toolName}-1`, toolName, content, isError, timestamp: 0 };
}

test("history renders labelled user/assistant/tool text in order before the latest user turn", () => {
	const messages: Message[] = [
		user([{ type: "text", text: "open notes.md" }]),
		assistant([
			{ type: "text", text: "Reading it." },
			{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "notes.md" } },
		]),
		toolResult("read", [{ type: "text", text: "# Notes" }]),
		assistant([{ type: "text", text: "It has a heading." }]),
		user("summarise it"),
	];
	const expected = [
		"[user]\nopen notes.md",
		"[assistant]\nReading it.",
		'[tool call read] {"path":"notes.md"}',
		"[tool result read]\n# Notes",
		"[assistant]\nIt has a heading.",
		"[user]\nsummarise it",
	].join("\n\n");
	assert.deepEqual(toCliInput(messages).userContent, [{ type: "text", text: expected }]);
});

test("images in user and tool-result content survive replay as base64 blocks", () => {
	const messages: Message[] = [
		user([{ type: "text", text: "look" }, { type: "image", data: "AAAA", mimeType: "image/png" }]),
		assistant([{ type: "toolCall", id: "shot-1", name: "screenshot", arguments: {} }]),
		toolResult("screenshot", [{ type: "image", data: "BBBB", mimeType: "image/jpeg" }]),
		user("compare"),
	];
	assert.deepEqual(toCliInput(messages).userContent, [
		{ type: "text", text: "[user]\nlook" },
		{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
		{ type: "text", text: "[tool call screenshot] {}\n\n[tool result screenshot]" },
		{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BBBB" } },
		{ type: "text", text: "[user]\ncompare" },
	]);
});

test("error tool results and thinking blocks keep their replay semantics", () => {
	const messages: Message[] = [
		user("open missing.md"),
		assistant([
			{ type: "thinking", thinking: "secret plan" },
			{ type: "text", text: "Trying." },
			{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "missing.md" } },
		]),
		toolResult("read", [{ type: "text", text: "ENOENT" }], true),
		user("why?"),
	];
	const expected = [
		"[user]\nopen missing.md",
		"[assistant]\nTrying.",
		'[tool call read] {"path":"missing.md"}',
		"[tool result read error]\nENOENT",
		"[user]\nwhy?",
	].join("\n\n");
	assert.deepEqual(toCliInput(messages).userContent, [{ type: "text", text: expected }]);
});

test("system prompt and tool set follow the live history, not the first message", () => {
	const messages: Message[] = [
		system({ content: "You are a tutor.", toolsAdded: [READ_TOOL, WRITE_TOOL] }),
		user("hi"),
		system({ content: "The learner switched topics.", toolsRemoved: [{ name: "read" }] }),
		user("next"),
	];
	const input = toCliInput(messages);
	assert.equal(input.systemPrompt, "You are a tutor.\n\nThe learner switched topics.");
	assert.deepEqual(input.tools.map((tool) => tool.name), ["write"]);
});

test("startup arguments never contain --resume and replay travels as one user stream-json line", () => {
	const args = toWorkBuddyArgs({
		model: "balanced-model", effort: "medium", systemPromptFile: "/p.md", mcpConfigFile: "/m.json", disallowedTools: [],
	});
	assert(!args.includes("--resume"), "D5: --resume is disabled even though the CLI advertises it");
	assert(args.includes("--no-session-persistence"));
	assert.deepEqual(JSON.parse(toStreamJsonLine([{ type: "text", text: "hi" }])), {
		type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] },
	});
});
