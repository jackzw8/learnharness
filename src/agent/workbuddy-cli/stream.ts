import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type StopReason,
	type StreamFunction,
	type ThinkingLevel,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { parseStreamingJson, parseToolCallArguments } from "@earendil-works/pi-ai/utils/json-parse";

import { externalCliEnv } from "../../core/auth-env.ts";
import type { LhMessage } from "../../core/native-messages.ts";
import { WorkBuddyLaunchError, createWorkBuddyLauncher } from "./launch.ts";
import { parseCliLine, type CliBlock, type CliEvent, type CliUsage } from "./cli-events.ts";
import { WorkBuddyCliError } from "./constants.ts";
import { toCliInput, toStreamJsonLine } from "./transcript.ts";

type RunOptions = { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal };
type WorkBuddyChild = ChildProcessWithoutNullStreams | null;
export type RunWorkBuddyCli = (args: string[], options: RunOptions) => WorkBuddyChild | Promise<WorkBuddyChild>;

const PRIVATE_FILE_MODE = 0o600;
// S2 is a one-way chain: tool intent is recorded but not executed (S3 adds admission).
// A tool_use therefore ends the turn with stopReason "toolUse" and its calls are
// exposed only for a future admitted continuation, never run from stdout.
const STOP_REASONS: Record<string, StopReason> = {
	end_turn: "stop", stop_sequence: "stop", max_tokens: "length", tool_use: "toolUse", refusal: "error",
};
const EFFORTS: Record<ThinkingLevel, string> = {
	minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max",
};
const ABORT_MESSAGE = "Request was aborted";
const START_FAILED_MESSAGE = "WorkBuddy CLI failed to start";
const NO_STOP_REASON_MESSAGE = "WorkBuddy CLI ended the message without a stop reason";
const NOT_SIGNED_IN_ERROR = "authentication_failed";

/** Redact credential-bearing fields before any stderr text reaches logs. */
export function redactSensitive(text: string): string {
	return text
		.replace(/("(?:token|access_token|keycloak|authorization|enterprise_id|enterprise-id|email)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"')
		.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[redacted]");
}

export function toEffort(level: ThinkingLevel | undefined): string {
	return level ? EFFORTS[level] : "medium";
}

export type WorkBuddyArgsInput = {
	model: string;
	effort: string;
	systemPromptFile: string;
	mcpConfigFile: string;
	disallowedTools: string[];
};

/** S1-verified flags only: --help confirmed --system-prompt-file, not an -file variant of append. */

/** D3 startup contract, verified against v2.176.0 --help in S1. */
export function toWorkBuddyArgs(input: WorkBuddyArgsInput): string[] {
	return [
		"-p",
		"--output-format", "stream-json",
		"--input-format", "stream-json",
		"--include-partial-messages",
		"--model", input.model,
		"--effort", input.effort,
		"--system-prompt-file", input.systemPromptFile,
		"--tools", "",
		...(input.disallowedTools.length > 0 ? ["--disallowedTools", input.disallowedTools.join(",")] : []),
		"--strict-mcp-config",
		"--mcp-config", input.mcpConfigFile,
		"--setting-sources", "",
		"--settings", JSON.stringify({ disableAllHooks: true, outputStyle: "default" }),
		"--no-session-persistence",
		"-y",
	];
}

/** The CLI's native auth/routing stays available; only key-store injections are removed. */
export function toWorkBuddyEnv(): NodeJS.ProcessEnv {
	return {
		...externalCliEnv(),
		CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: "1",
		// CODEBUDDY_IS_SANDBOX=1 is deliberately NOT set (official: high-risk full pass).
	};
}

function createOutput(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
		usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending", timestamp: Date.now(),
	};
}

class WorkBuddyTurn {
	private readonly output: AssistantMessage & Pick<LhMessage, "cliContextWindow">;
	private readonly contentIndexes = new Map<number, number>();
	private readonly partialJson = new Map<number, string>();
	private readonly toolBlocks = new Map<number, ToolCall>();
	/** Tool intents seen on the stream; recorded, never executed in S2. */
	private readonly intents: ToolCall[] = [];
	started = false;
	finished = false;

	constructor(
		private readonly stream: AssistantMessageEventStream,
		model: Model<Api>,
	) {
		this.output = createOutput(model);
	}

	handle(event: CliEvent): void {
		if (this.finished) return;
		switch (event.type) {
			case "messageStart":
				this.updateUsage(event.usage);
				this.start();
				return;
			case "usageUpdate":
				// A snapshot, never accumulated again into token totals.
				return;
			case "blockStart":
				this.startBlock(event.index, event.block);
				return;
			case "textDelta": {
				const found = this.getBlock(event.index);
				if (!found || found.block.type !== "text") return;
				found.block.text += event.text;
				this.stream.push({ type: "text_delta", contentIndex: found.contentIndex, delta: event.text, partial: this.output });
				return;
			}
			case "thinkingDelta": {
				const found = this.getBlock(event.index);
				if (!found || found.block.type !== "thinking") return;
				found.block.thinking += event.thinking;
				this.stream.push({ type: "thinking_delta", contentIndex: found.contentIndex, delta: event.thinking, partial: this.output });
				return;
			}
			case "toolInputDelta": {
				const found = this.getBlock(event.index);
				if (!found || found.block.type !== "toolCall") return;
				const partialJson = (this.partialJson.get(event.index) ?? "") + event.partialJson;
				this.partialJson.set(event.index, partialJson);
				found.block.arguments = parseStreamingJson(partialJson);
				return;
			}
			case "blockStop":
				this.stopBlock(event.index);
				return;
			case "messageDelta":
				this.updateUsage(event.usage);
				if (event.stopReason) this.setStopReason(event.stopReason);
				return;
			case "messageStop":
				// S2 has no admission/continuation mechanism: a tool_use intent
				// completes the turn (recorded, never executed). S3 will hold the
				// turn open until a matching MCP request is admitted.
				this.finish();
				return;
			case "assistantError":
				this.fail(event.error === NOT_SIGNED_IN_ERROR ? WorkBuddyCliError.NotSignedIn : event.text || event.error, "error");
				return;
			case "resultError":
				this.fail(event.text, "error");
				return;
			case "toolResults":
				// S2 records but does not execute; results are ignored here.
				return;
		}
	}

	getIntents(): readonly ToolCall[] { return this.intents; }
	getMessage(): AssistantMessage { return this.output; }

	fail(message: string, reason: "aborted" | "error"): void {
		if (this.finished) return;
		this.finished = true;
		this.output.stopReason = reason;
		this.output.errorMessage = message;
		this.stream.push({ type: "error", reason, error: this.output });
		this.stream.end();
	}

	private start(): void {
		if (this.started) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.output });
	}

	private startBlock(index: number, block: CliBlock): void {
		const contentIndex = this.output.content.length;
		this.contentIndexes.set(index, contentIndex);
		switch (block.type) {
			case "text":
				this.output.content.push({ type: "text", text: "" });
				this.stream.push({ type: "text_start", contentIndex, partial: this.output });
				return;
			case "thinking":
				this.output.content.push({ type: "thinking", thinking: "" });
				this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
				return;
			case "toolUse":
				this.toolBlocks.set(index, { type: "toolCall", id: block.id, name: block.name, arguments: {} });
				return;
		}
	}

	private getBlock(index: number): { contentIndex: number; block: AssistantMessage["content"][number] } | null {
		const tool = this.toolBlocks.get(index);
		if (tool) return { contentIndex: -1, block: tool };
		const contentIndex = this.contentIndexes.get(index);
		if (contentIndex === undefined) return null;
		const block = this.output.content[contentIndex];
		return block ? { contentIndex, block } : null;
	}

	private stopBlock(index: number): void {
		const found = this.getBlock(index);
		if (!found) return;
		const { contentIndex, block } = found;
		this.contentIndexes.delete(index);
		switch (block.type) {
			case "text":
				this.stream.push({ type: "text_end", contentIndex, content: block.text, partial: this.output });
				return;
			case "thinking":
				this.stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: this.output });
				return;
			case "toolCall":
				Object.assign(block, parseToolCallArguments(this.partialJson.get(index) ?? ""));
				this.partialJson.delete(index);
				this.toolBlocks.delete(index);
				this.intents.push(block);
				return;
		}
	}

	private updateUsage(usage: CliUsage): void {
		Object.assign(this.output.usage, usage);
		const { input, output, cacheRead, cacheWrite } = this.output.usage;
		this.output.usage.totalTokens = input + output + cacheRead + cacheWrite;
	}

	private setStopReason(stopReason: string): void {
		const mapped = STOP_REASONS[stopReason];
		if (!mapped) {
			this.output.stopReason = "error";
			this.output.errorMessage = `Unhandled stop reason: ${stopReason}`;
			return;
		}
		this.output.stopReason = mapped;
	}

	private finish(): void {
		const { stopReason } = this.output;
		if (stopReason === "error") { this.fail(this.output.errorMessage ?? "The model refused to complete the request", "error"); return; }
		if (stopReason === "pending" || stopReason === "aborted") { this.fail(this.output.errorMessage ?? NO_STOP_REASON_MESSAGE, "error"); return; }
		this.finished = true;
		this.stream.push({ type: "done", reason: stopReason, message: this.output });
		this.stream.end();
	}
}

type TurnFiles = { cwd: string; privateDir: string; systemPromptFile: string; mcpConfigFile: string };

async function createTurnFiles(systemPrompt: string, mcpConfig: string): Promise<TurnFiles> {
	const cwd = await mkdtemp(join(tmpdir(), "workbuddy-cli-cwd-"));
	let privateDir: string | undefined;
	try {
		privateDir = await mkdtemp(join(tmpdir(), "workbuddy-cli-private-"));
		const systemPromptFile = join(privateDir, "system-prompt.md");
		const mcpConfigFile = join(privateDir, "mcp.json");
		await writeFile(systemPromptFile, systemPrompt, { mode: PRIVATE_FILE_MODE });
		await writeFile(mcpConfigFile, mcpConfig, { mode: PRIVATE_FILE_MODE });
		return { cwd, privateDir, systemPromptFile, mcpConfigFile };
	} catch (error) {
		await Promise.all([rm(cwd, { recursive: true, force: true }), ...(privateDir ? [rm(privateDir, { recursive: true, force: true })] : [])]);
		throw error;
	}
}

async function startProcess(
	runCli: RunWorkBuddyCli,
	turn: WorkBuddyTurn,
	model: Model<Api>,
	context: { messages: Parameters<typeof toCliInput>[0] },
	options: SimpleStreamOptions | undefined,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	const input = toCliInput(context.messages);
	const files = await createTurnFiles(input.systemPrompt, "{}");
	const cleanup = () => Promise.all([rm(files.cwd, { recursive: true, force: true }), rm(files.privateDir, { recursive: true, force: true })]);

	// S2 has no bridge yet: an empty MCP config keeps the CLI's tool surface closed.
	const args = toWorkBuddyArgs({
		model: model.id,
		effort: toEffort(options?.reasoning),
		systemPromptFile: files.systemPromptFile,
		mcpConfigFile: files.mcpConfigFile,
		disallowedTools: [],
	});

	let child: WorkBuddyChild;
	try {
		child = await runCli(args, { cwd: files.cwd, env, signal: options?.signal });
	} catch (error) {
		await cleanup();
		throw error;
	}
	if (!child) {
		turn.fail(WorkBuddyCliError.CliNotFound, "error");
		await cleanup();
		return;
	}

	let stderr = "";
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		// A CLI that exits without a final stream event must not leave the turn pending.
		if (!turn.finished) turn.fail(START_FAILED_MESSAGE, "error");
		await cleanup();
	};
	child.once("close", () => { void close(); });
	child.once("error", (error) => {
		console.error("WorkBuddy CLI process failed:", redactSensitive(String(error)));
		turn.fail(START_FAILED_MESSAGE, "error");
		void close();
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => { stderr = redactSensitive((stderr + chunk).slice(-65_536)); });
	child.stdin.on("error", (error) => console.error("WorkBuddy CLI stdin closed early:", redactSensitive(String(error))));
	child.once("close", () => { if (stderr) console.error("WorkBuddy CLI stderr:", stderr); });

	createInterface({ input: child.stdout }).on("line", (line) => {
		try {
			const event = parseCliLine(line);
			if (event) turn.handle(event);
		} catch {
			turn.fail("WorkBuddy CLI emitted malformed stream output", "error");
		}
	});

	if (options?.signal?.aborted) { turn.fail(ABORT_MESSAGE, "aborted"); child.kill(); await close(); return; }
	options?.signal?.addEventListener("abort", () => { turn.fail(ABORT_MESSAGE, "aborted"); child.kill(); }, { once: true });
	// S2 is a single one-way turn: write the input line then close stdin so the
	// CLI knows the prompt is complete and can emit its final result.
	child.stdin.write(`${toStreamJsonLine(input.userContent)}\n`);
	child.stdin.end();
}

export function createWorkBuddyStreamFunction(runCli: RunWorkBuddyCli): StreamFunction<Api, SimpleStreamOptions> {
	return (model, context, options) => {
		const stream = createAssistantMessageEventStream();
		const turn = new WorkBuddyTurn(stream, model);
		const env = toWorkBuddyEnv();
		startProcess(runCli, turn, model, context, options, env).catch((error: unknown) => {
			console.error("WorkBuddy CLI turn failed:", redactSensitive(String(error)));
			turn.fail(
				options?.signal?.aborted ? ABORT_MESSAGE : error instanceof WorkBuddyLaunchError ? error.message : START_FAILED_MESSAGE,
				options?.signal?.aborted ? "aborted" : "error",
			);
		});
		return stream;
	};
}

export const streamWorkBuddyCli = createWorkBuddyStreamFunction(createWorkBuddyLauncher());
