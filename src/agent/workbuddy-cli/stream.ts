import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";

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
import { BRIDGE_SERVER_NAME, createToolBridge, toolNameFromMcp, type PendingToolCall, type ToolBridge } from "./tool-bridge.ts";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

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
	/** Tool intents seen on the stream. Only admitted after MCP triple-match. */
	private readonly intents: ToolCall[] = [];
	/** The current message called a harness tool by its bare name; CLI rejects it. */
	skippedBareCall = false;
	started = false;
	finished = false;

	constructor(
		private readonly stream: AssistantMessageEventStream,
		model: Model<Api>,
		private readonly harnessToolNames: ReadonlySet<string>,
	) {
		this.output = createOutput(model);
	}

	handle(event: CliEvent): void {
		if (this.finished) return;
		switch (event.type) {
			case "messageStart":
				this.skippedBareCall = false;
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
				// Tool intent alone never finishes the turn: hold it open until
				// a matching authenticated MCP request is admitted (S3).
				if (this.output.stopReason !== "toolUse") this.finish();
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

	get waitingForAdmission(): boolean { return !this.finished && this.output.stopReason === "toolUse"; }
	getIntents(): readonly ToolCall[] { return this.intents; }
	getMessage(): AssistantMessage { return this.output; }

	/** Publish admitted calls to Pi. The ONLY path from intent to execution. */
	admit(calls: ToolCall[]): void {
		this.start();
		for (const call of calls) {
			const contentIndex = this.output.content.length;
			this.output.content.push(call);
			this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
			this.stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.output });
		}
		this.output.stopReason = "toolUse";
		this.finish();
	}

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
				if (!block.name.startsWith(`mcp__${BRIDGE_SERVER_NAME}__`)) {
					// A bare harness-tool call has no MCP bridge tool; the CLI
					// answers with an error and the model retries with the prefix.
					if (this.harnessToolNames.has(block.name)) {
						this.skippedBareCall = true;
						return;
					}
					this.fail("WorkBuddy CLI emitted an unsupported native tool call", "error");
					return;
				}
				this.toolBlocks.set(index, { type: "toolCall", id: block.id, name: toolNameFromMcp(block.name), arguments: {} });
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

/**
 * Holds the stream side of admission. A tool use is only executed after an
 * authenticated MCP request whose identity, name and arguments match the
 * streamed intent. Anything else fails closed — there is no stdout-only path.
 */
class WorkBuddyProcess {
	private sourceCalls: ToolCall[] = [];
	private sourceComplete = false;
	private admitted: PendingToolCall[] = [];
	private readonly cancelledIds = new Set<string>();
	private stopping = false;

	constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly bridge: ToolBridge,
		private readonly turn: WorkBuddyTurn,
	) {}

	/** Only authenticated MCP requests, never stdout intent alone, admit side effects. */
	flushAdmissions(): void {
		if (this.stopping || this.turn.finished || !this.sourceComplete) return;
		const pending = this.bridge.getPendingToolCalls();
		if (pending.length === 0) return;
		const calls: ToolCall[] = [];
		for (const call of pending) {
			const intent = this.sourceCalls.find((candidate) => candidate.id === call.id);
			if (!intent || intent.name !== call.name || !isDeepStrictEqual(intent.arguments, call.arguments)) {
				this.fail("WorkBuddy CLI compatibility error: MCP call does not match its streamed tool intent");
				return;
			}
			calls.push(intent);
		}
		this.sourceCalls = this.sourceCalls.filter((call) => !pending.some((admitted) => admitted.id === call.id));
		this.admitted = pending;
		this.turn.admit(calls);
		this.kill(); // No held-child reuse in this stage: admit the batch, then exit.
	}

	cancelCall(call: PendingToolCall): void {
		this.cancelledIds.add(call.id);
		this.sourceCalls = this.sourceCalls.filter((intent) => intent.id !== call.id);
	}

	fail(message: string): void {
		this.stopping = true;
		this.turn.fail(message, "error");
		this.kill();
	}

	kill(): void {
		if (this.stopping && this.child.killed) return;
		this.stopping = true;
		if (!this.child.killed) this.child.kill();
	}

	get isStopping(): boolean { return this.stopping; }
	get admittedCalls(): readonly PendingToolCall[] { return this.admitted; }

	handleLine(line: string): void {
		if (this.stopping || !line.trim()) return;
		const event = parseCliLine(line);
		if (!event) return;

		if (event.type === "toolResults") {
			// A tool_result before admission means the CLI ran the tool itself
			// (native tool, not through the bridge). Fail closed.
			if (event.ids.some((id) => this.sourceCalls.some((call) => call.id === id))) {
				this.fail("WorkBuddy CLI returned a tool result before MCP admission");
			}
			return;
		}
		if (this.turn.finished) {
			this.fail("WorkBuddy CLI moved on while harness tool calls were waiting for results");
			return;
		}
		if (event.type === "messageStart" && this.sourceComplete && this.sourceCalls.length > 0) {
			this.fail("WorkBuddy CLI moved on without admitting its harness tool calls");
			return;
		}
		this.turn.handle(event);
		if (this.turn.finished) { this.kill(); return; }
		if (event.type === "messageStop" && this.turn.waitingForAdmission) {
			const intents = this.turn.getIntents();
			if (intents.length === 0 && this.turn.skippedBareCall) return;
			if (intents.length === 0 || new Set(intents.map((call) => call.id)).size !== intents.length) {
				this.fail("WorkBuddy CLI emitted an invalid tool batch");
				return;
			}
			this.sourceCalls = intents.filter((call) => !this.cancelledIds.has(call.id));
			this.sourceComplete = true;
			this.flushAdmissions();
		}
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
	let processObj: WorkBuddyProcess | undefined;
	const bridge = await createToolBridge(input.tools, {
		onCall: () => processObj?.flushAdmissions(),
		onError: (error) => processObj?.fail(error.message),
		onCancel: (call) => processObj?.cancelCall(call),
	});
	let files: TurnFiles;
	try {
		files = await createTurnFiles(input.systemPrompt, bridge.mcpConfig);
	} catch (error) {
		await bridge.close();
		throw error;
	}
	const cleanup = async () => {
		await bridge.close();
		await Promise.all([rm(files.cwd, { recursive: true, force: true }), rm(files.privateDir, { recursive: true, force: true })]);
	};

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
	processObj = new WorkBuddyProcess(child, bridge, turn);
	const close = async () => {
		if (closed) return;
		closed = true;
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
		try { processObj.handleLine(line); }
		catch { processObj.fail("WorkBuddy CLI emitted malformed stream output"); }
	});

	if (options?.signal?.aborted) {
		turn.fail(ABORT_MESSAGE, "aborted");
		processObj.kill();
		await close();
		return;
	}
	options?.signal?.addEventListener("abort", () => { turn.fail(ABORT_MESSAGE, "aborted"); processObj.kill(); }, { once: true });
	child.stdin.write(`${toStreamJsonLine(input.userContent)}\n`);
	child.stdin.end();
}

export function createWorkBuddyStreamFunction(runCli: RunWorkBuddyCli): StreamFunction<Api, SimpleStreamOptions> {
	return (model, context, options) => {
		const stream = createAssistantMessageEventStream();
		const harnessToolNames = new Set(getCurrentTools(context.messages).map((tool) => tool.name));
		const turn = new WorkBuddyTurn(stream, model, harnessToolNames);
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
