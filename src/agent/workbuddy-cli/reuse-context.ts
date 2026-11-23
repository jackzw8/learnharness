import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

/** Compare model-visible history, not app IDs, timestamps, usage, or thinking. */
export function conversationForWorkBuddyReuse(messages: Message[]): unknown[] {
	return messages.flatMap((message): unknown[] => {
		switch (message.role) {
			case "system": return [];
			case "user": return [{ role: message.role, content: message.content }];
			case "assistant": return [{ role: message.role, content: message.content }];
			case "toolResult": return [{
				role: message.role,
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				content: message.content,
				isError: message.isError,
			}];
		}
	});
}

/**
 * Configuration that could change how a held CLI process interprets its next
 * tool results. TypeBox schema symbols are not wire configuration, so normalise
 * through JSON the same way the S2 transcript does.
 */
export function configurationForWorkBuddyReuse(model: Model<Api>, messages: Message[], effort: string): unknown {
	const systemPrompt = getCurrentSystemPrompt(messages);
	const tools = getCurrentTools(messages);
	return JSON.parse(JSON.stringify({ model, effort, systemPrompt, tools })) as unknown;
}
