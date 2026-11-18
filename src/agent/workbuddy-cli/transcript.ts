import type { ImageContent, Message, TextContent, Tool } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

export type CliContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; source: { type: "base64"; media_type: string; data: string } };

export type CliInput = {
	systemPrompt: string;
	tools: Tool[];
	userContent: CliContentBlock[];
};

type ReplayPart = string | ImageContent;

function toImageBlock(image: ImageContent): CliContentBlock {
	return { type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } };
}

function getLabelledParts(label: string, content: string | (TextContent | ImageContent)[]): ReplayPart[] {
	if (typeof content === "string") return [`${label}\n${content}`];
	const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	const images = content.filter((block) => block.type === "image");
	return [text ? `${label}\n${text}` : label, ...images];
}

function getReplayParts(message: Message): ReplayPart[] {
	switch (message.role) {
		case "system": return [];
		case "user": return getLabelledParts("[user]", message.content);
		case "assistant":
			return message.content.flatMap((block) => {
				if (block.type === "text") return [`[assistant]\n${block.text}`];
				if (block.type === "toolCall") return [`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`];
				return [];
			});
		case "toolResult": {
			const label = message.isError ? `[tool result ${message.toolName} error]` : `[tool result ${message.toolName}]`;
			return getLabelledParts(label, message.content);
		}
	}
}

function toContentBlocks(parts: ReplayPart[]): CliContentBlock[] {
	const blocks: CliContentBlock[] = [];
	let pending: string[] = [];
	const flush = () => { if (pending.length > 0) blocks.push({ type: "text", text: pending.join("\n\n") }); pending = []; };
	for (const part of parts) {
		if (typeof part === "string") pending.push(part);
		else { flush(); blocks.push(toImageBlock(part)); }
	}
	flush();
	return blocks;
}

function toUnlabelledBlocks(content: string | (TextContent | ImageContent)[]): CliContentBlock[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return content.map((block) => (block.type === "text" ? { type: "text", text: block.text } : toImageBlock(block)));
}

function toUserContent(conversation: Message[]): CliContentBlock[] {
	const [first] = conversation;
	if (conversation.length === 1 && first?.role === "user") return toUnlabelledBlocks(first.content);
	return toContentBlocks(conversation.flatMap(getReplayParts));
}

export function toCliInput(messages: Message[]): CliInput {
	const conversation = messages.filter((message) => message.role !== "system");
	return { systemPrompt: getCurrentSystemPrompt(messages), tools: getCurrentTools(messages), userContent: toUserContent(conversation) };
}

export function toStreamJsonLine(content: CliContentBlock[]): string {
	return JSON.stringify({ type: "user", message: { role: "user", content } });
}
