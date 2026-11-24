import type { Usage } from "@earendil-works/pi-ai";

export type CliUsage = Partial<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">>;

export type CliBlock = { type: "text" } | { type: "thinking" } | { type: "toolUse"; id: string; name: string };

export type CliEvent =
	| { type: "messageStart"; usage: CliUsage; messageId?: string }
	| { type: "blockStart"; index: number; block: CliBlock }
	| { type: "textDelta"; index: number; text: string }
	| { type: "thinkingDelta"; index: number; thinking: string }
	| { type: "toolInputDelta"; index: number; partialJson: string }
	| { type: "blockStop"; index: number }
	| { type: "messageDelta"; stopReason: string | null; usage: CliUsage }
	| { type: "messageStop" }
	| { type: "assistantError"; error: string; text: string }
	| { type: "resultError"; text: string }
	| { type: "toolResults"; ids: string[] }
	/** A usage_update snapshot; never accumulated a second time (S1 P13). */
	| { type: "usageUpdate"; usage: CliUsage };

type RawUsage = {
	input_tokens?: number | null;
	output_tokens?: number | null;
	cache_read_input_tokens?: number | null;
	cache_creation_input_tokens?: number | null;
};

type RawContentBlock = { type: string; id?: string; name?: string; text?: string; thinking?: string; tool_use_id?: string };

type RawDelta = {
	type?: string;
	text?: string;
	thinking?: string;
	partial_json?: string;
	stop_reason?: string | null;
};

type RawStreamEvent = {
	type?: string;
	index?: number;
	message?: { usage?: RawUsage; id?: string };
	content_block?: RawContentBlock;
	delta?: RawDelta;
	usage?: RawUsage;
};

type RawLine = {
	type?: string;
	subtype?: string;
	event?: RawStreamEvent;
	error?: string | null;
	message?: { role?: string; content?: RawContentBlock[]; usage?: RawUsage };
	is_error?: boolean;
	result?: string;
	errors?: string[];
	usage?: RawUsage;
};

function toUsage(raw: RawUsage): CliUsage {
	const usage: CliUsage = {};
	if (typeof raw.input_tokens === "number") usage.input = raw.input_tokens;
	if (typeof raw.output_tokens === "number") usage.output = raw.output_tokens;
	if (typeof raw.cache_read_input_tokens === "number") usage.cacheRead = raw.cache_read_input_tokens;
	if (typeof raw.cache_creation_input_tokens === "number") usage.cacheWrite = raw.cache_creation_input_tokens;
	return usage;
}

function toBlock(raw: RawContentBlock): CliBlock | null {
	switch (raw.type) {
		case "text": return { type: "text" };
		case "thinking": return { type: "thinking" };
		case "tool_use":
			if (typeof raw.id !== "string" || typeof raw.name !== "string") return null;
			return { type: "toolUse", id: raw.id, name: raw.name };
		default: return null;
	}
}

function parseDelta(index: number, delta: RawDelta): CliEvent | null {
	switch (delta.type) {
		case "text_delta":
			return typeof delta.text === "string" ? { type: "textDelta", index, text: delta.text } : null;
		case "thinking_delta":
			return typeof delta.thinking === "string" ? { type: "thinkingDelta", index, thinking: delta.thinking } : null;
		case "input_json_delta":
			return typeof delta.partial_json === "string" ? { type: "toolInputDelta", index, partialJson: delta.partial_json } : null;
		default: return null;
	}
}

function parseStreamEvent(event: RawStreamEvent): CliEvent | null {
	switch (event.type) {
		case "message_start":
			return { type: "messageStart", usage: toUsage(event.message?.usage ?? {}), messageId: event.message?.id };
		case "message_delta":
			return { type: "messageDelta", stopReason: event.delta?.stop_reason ?? null, usage: toUsage(event.usage ?? {}) };
		case "message_stop":
			return { type: "messageStop" };
		case "content_block_start": {
			if (!event.content_block || event.index === undefined) return null;
			const block = toBlock(event.content_block);
			return block ? { type: "blockStart", index: event.index, block } : null;
		}
		case "content_block_delta":
			return event.index === undefined || !event.delta ? null : parseDelta(event.index, event.delta);
		case "content_block_stop":
			return event.index === undefined ? null : { type: "blockStop", index: event.index };
		default: return null;
	}
}

function getText(line: RawLine): string {
	const blocks = Array.isArray(line.message?.content) ? line.message.content : [];
	return blocks.flatMap((block) => (block.type === "text" && block.text ? [block.text] : [])).join("\n");
}

function getResultErrorText(line: RawLine): string {
	if (line.result) return line.result;
	if (line.errors?.length) return line.errors.join("\n");
	return `WorkBuddy CLI failed: ${line.subtype ?? "unknown error"}`;
}

/**
 * Parse one ndjson line. Unknown events (including task_* and control_response)
 * return null and never carry usage into the token count.
 */
export function parseCliLine(text: string): CliEvent | null {
	let parsed: unknown;
	try { parsed = JSON.parse(text); } catch { return null; }
	if (typeof parsed !== "object" || parsed === null) return null;

	const line = parsed as RawLine;

	switch (line.type) {
		case "stream_event":
			return line.event ? parseStreamEvent(line.event) : null;

		case "system":
			// CodeBuddy emits usage_update as a system subtype snapshot and
			// task_* events. Neither is an assistant token delta; tag the
			// snapshot for diagnostics only (never accumulated in the turn).
			if (line.subtype === "usage_update" && line.usage) return { type: "usageUpdate", usage: toUsage(line.usage) };
			return null;

		case "assistant":
			if (typeof line.error === "string") return { type: "assistantError", error: line.error, text: getText(line) };
			return null;

		case "user": {
			const blocks = Array.isArray(line.message?.content) ? line.message.content : [];
			const ids = blocks.flatMap((block) => block.type === "tool_result" && typeof block.tool_use_id === "string" ? [block.tool_use_id] : []);
			return ids.length ? { type: "toolResults", ids } : null;
		}

		case "result":
			if (line.is_error === true) return { type: "resultError", text: getResultErrorText(line) };
			return null;

		// control_request / control_response are deliberately ignored here.
		default: return null;
	}
}
