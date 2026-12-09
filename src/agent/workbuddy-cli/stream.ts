import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFileSync } from "node:fs";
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
	type Message,
	type Model,
	type SimpleStreamOptions,
	type ToolResultMessage,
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
import { WORKBUDDY_CLI_PATH_HINT } from "../../core/contracts/workbuddy-cli.ts";
import { WorkBuddyContextWindowProbe } from "./context-window.ts";
import { addWorkBuddyLiveProcess, getWorkBuddyLiveProcess, removeWorkBuddyLiveProcess, type WorkBuddyLiveProcess } from "./live-processes.ts";
import { configurationForWorkBuddyReuse, conversationForWorkBuddyReuse } from "./reuse-context.ts";
import { toCliInput, toStreamJsonLine } from "./transcript.ts";
import { BRIDGE_SERVER_NAME, WORKBUDDY_IDENTITY_KEY, createToolBridge, toolNameFromMcp, type PendingToolCall, type ToolBridge } from "./tool-bridge.ts";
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
// Keep the held child's MCP wait under the CLI's own tool timeout (source-verified
// v2.176.0 dist: McpUtils.getToolTimeout reads MCP_TOOL_TIMEOUT).
const MCP_TOOL_TIMEOUT_MS = 30 * 60_000;
const START_FAILED_MESSAGE = "WorkBuddy CLI failed to start";
const NO_STOP_REASON_MESSAGE = "WorkBuddy CLI ended the message without a stop reason";
const NOT_SIGNED_IN_ERROR = "authentication_failed";
// The CLI streams several tool_use intents in one message but its MCP calls can
// reach the bridge hundreds of ms apart (captured: 98ms then 377ms between
// list_sessions and ls). Wait this long for the rest of a multi-tool batch so
// they are admitted together. On timeout admit whatever arrived and abandon the
// rest: an intent whose call never comes (internally handled, or a stale replay
// of an already-answered tool) must not be left in sourceCalls to block the
// next messageStart.
const ADMISSION_GRACE_MS = 1000;

/** Optional admission trace for cross-process CLI/MCP diagnosis. Off by default. */
function admitDiag(tag: string, data: unknown): void {
	const file = process.env.WB_ADMIT_LOG;
	if (!file) return;
	try {
		appendFileSync(file, `[${new Date().toISOString()}] [${tag}] ${JSON.stringify(data)}\n`);
	} catch { /* diagnostics must never affect the turn */ }
}

/**
 * True while a multi-tool batch is still arriving: one CLI message streams N
 * tool_use intents but its MCP calls reach the bridge at different times. Admit
 * early and the late calls find no intent. Wait until pending catches up, or
 * `force` (the grace timeout) admits whatever is present. A pending count of 0
 * is handled by the caller before this check.
 */
export function needsAdmissionGrace(pendingCount: number, intentCount: number, force: boolean): boolean {
	return !force && pendingCount > 0 && pendingCount < intentCount;
}

/** True only when the text parses as one complete JSON object (no trailing junk). */
function parsesAsObject(text: string): boolean {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value);
	} catch {
		return false;
	}
}

/** Redact credential-bearing fields before any stderr text reaches logs. */
export function redactSensitive(text: string): string {
	return text
		.replace(/("(?:token|access_token|keycloak|authorization|enterprise_id|enterprise-id|email)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"')
		.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[redacted]");
}

export function toEffort(level: ThinkingLevel | undefined): string {
	return level ? EFFORTS[level] : "medium";
}

/**
 * Fork-local (2026-11-25): tell the model the REAL callable tool names.
 *
 * The CLI serves every harness tool through the LearnHarness MCP server, so the
 * wire name is `mcp__learnharness__<tool>`. Learning prompts deliberately speak
 * the bare names (`ask_user_question`, `probe`, `quiz`). Without this note the
 * model looks for the bare names and cannot match them to the MCP-prefixed ones.
 * Note: a capture proved the DSML-text symptom was caused by defer loading hiding
 * MCP tools behind ToolSearch/DeferExecuteTool (now disabled in toWorkBuddyEnv);
 * this note still helps the model map bare prompt names to prefixed wire names.
 * Tool-free turns get no note.
 */
export function withMcpToolNaming(systemPrompt: string, toolCount: number): string {
	if (toolCount <= 0) return systemPrompt;
	const note = [
		"# Tool naming",
		`Every harness tool is served by the "${BRIDGE_SERVER_NAME}" MCP server, so its callable name carries the MCP prefix:`,
		`\`mcp__${BRIDGE_SERVER_NAME}__<tool>\` — for example \`mcp__${BRIDGE_SERVER_NAME}__ask_user_question\`.`,
		"When a prompt names a tool by its bare name, call it with this prefix. A bare name is not callable in this environment; do not write tool calls as text.",
	].join("\n");
	return `${systemPrompt}\n\n---\n\n${note}`;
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

/**
 * Fork-local (2026-11-25): pair authenticated MCP calls with their streamed
 * intents. Two CLI quirks drive this:
 *  - workbuddy.ai/messageId is message-scoped, so one message calling two tools
 *    yields MCP calls SHARING one identity -> identity alone is not unique.
 *  - the CLI may rewrite a tool's stdout name (captured: stdout `ls`, MCP call
 *    `list_sessions`) -> the stdout name cannot be trusted as the callable name.
 * Pair on identity + arguments (both are byte-identical across stream and MCP),
 * consume each intent at most once, and use the AUTHENTICATED call's name as the
 * admitted tool name. The bridge already rejects undeclared tools, so a call
 * reaching here is a declared tool. Returns null (fail closed) on any gap: a
 * forged/altered call cannot borrow an identity with different arguments.
 */
/**
 * Admit authenticated MCP calls that have NO streamed stdout intent. The CLI
 * can retry a rejected tool call by issuing a corrected MCP call directly,
 * without re-streaming a tool_use (captured: a probe intent with a missing
 * required field was rejected, its tool_result echoed, then 3.3s later a
 * complete MCP call arrived with intents=[]). Only used when NO intent exists
 * at all -- if any intent is present, matchAdmissions stays strict so a forged
 * call cannot slip past a real one. Trust here rests on the bridge's two gates:
 * HTTP Authorization (timingSafeEqual) and the declared-tool whitelist.
 * The authenticated call's name/arguments are authoritative.
 */
export function matchOrphanCalls(pending: readonly PendingToolCall[]): Array<{ call: PendingToolCall; intent: ToolCall }> {
	return pending.map((call) => ({
		call,
		intent: { type: "toolCall" as const, id: call.id, name: call.name, arguments: call.arguments },
	}));
}

export function matchAdmissions(
	pending: readonly PendingToolCall[],
	intents: readonly ToolCall[],
	intentIdentity: (id: string) => string | undefined,
): Array<{ call: PendingToolCall; intent: ToolCall }> | null {
	const used = new Set<ToolCall>();
	const result: Array<{ call: PendingToolCall; intent: ToolCall }> = [];
	for (const call of pending) {
		// Two pairing tiers, both fail closed:
		//  1. identity + arguments — the CLI may rewrite a tool's name between
		//     stdout and the MCP call (captured `ls` -> `list_sessions`).
		//  2. name + arguments — the CLI's messageId is sometimes a fresh value
		//     that matches no intent identity (captured on a real turn), but the
		//     bridge already authenticated the call and rejected undeclared tools.
		const identityMatch = (candidate: ToolCall) => candidate.id === call.id || intentIdentity(candidate.id) === call.id;
		const argsMatch = (candidate: ToolCall) => isDeepStrictEqual(candidate.arguments, call.arguments);
		const intent = intents.find((candidate) => !used.has(candidate) && identityMatch(candidate) && argsMatch(candidate))
			?? intents.find((candidate) => !used.has(candidate) && candidate.name === call.name && argsMatch(candidate));
		if (!intent) return null;
		used.add(intent);
		// The authenticated MCP call is authoritative for the callable name;
		// keep the streamed tool_use id for result routing by Pi call id.
		result.push({ call, intent: { ...intent, name: call.name } });
	}
	return result;
}

/** The CLI's native auth/routing stays available; only key-store injections are removed. */
export function toWorkBuddyEnv(): NodeJS.ProcessEnv {
	return {
		...externalCliEnv(),
		CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: "1",
		// Fork-local (2026-11-25): keep MCP tools directly in the model's tools
		// array. With defer loading on, the CLI hides them behind ToolSearch and
		// invokes them via DeferExecuteTool across multiple internal turns whose
		// stop_reason becomes end_turn -- which our held-process reads as "done"
		// and kills the child before the real tool call is emitted. Verified by
		// capture: with this off, tools = [mcp__<server>__<tool>] in one turn.
		CODEBUDDY_DEFER_TOOL_LOADING: "false",
		// Give a held child headroom over the 10min host idle cap; the CLI's
		// own MCP fetch timeout is 30min, not a model deadline.
		MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_MS),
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
	/** D10 route A: CLI message id carried alongside each tool_use intent. */
	private readonly intentIdentities = new Map<string, string | undefined>();
	private currentMessageId: string | undefined;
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
				// Content-block indexes restart at 0 for every message. A block that
				// never got its stop (turn finished/aborted mid-stream) would leave a
				// stale partial_json under the same index, and the next message's
				// deltas would concatenate onto it -> `{}{}` and "Invalid arguments".
				this.contentIndexes.clear();
				this.partialJson.clear();
				this.toolBlocks.clear();
				this.currentMessageId = event.messageId;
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
				const previous = this.partialJson.get(event.index) ?? "";
				let partialJson = previous + event.partialJson;
				// Self-heal a restarted argument stream: if concatenation can no longer
				// parse but the incoming delta alone is a complete object, the CLI
				// re-emitted the call from the top. Use the fresh delta instead of
				// poisoning the batch with `{}{}`.
				if (previous.trim() && !parsesAsObject(partialJson) && parsesAsObject(event.partialJson)) {
					partialJson = event.partialJson;
				}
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
	/** Identity carried by the CLI for a streamed tool intent (route A: message id). */
	getIntentIdentity(toolUseId: string): string | undefined { return this.intentIdentities.get(toolUseId); }
	getMessage(): AssistantMessage { return this.output; }
	setContextWindow(tokens: number): void {
		if (!this.finished && Number.isSafeInteger(tokens) && tokens > 0) this.output.cliContextWindow = tokens;
	}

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
		switch (block.type) {
			case "text": {
				const contentIndex = this.output.content.length;
				this.contentIndexes.set(index, contentIndex);
				this.output.content.push({ type: "text", text: "" });
				this.stream.push({ type: "text_start", contentIndex, partial: this.output });
				return;
			}
			case "thinking": {
				const contentIndex = this.output.content.length;
				this.contentIndexes.set(index, contentIndex);
				this.output.content.push({ type: "thinking", thinking: "" });
				this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
				return;
			}
			case "toolUse": {
				// Fork-local (2026-11-26): the CLI reuses the SAME block index for
				// consecutive tool_use blocks in one message (captured: list_sessions
				// then ls, both index 2, only one block_stop). Finalize the previous
				// block before registering the new one, otherwise it is overwritten
				// and its arguments concatenate onto the next tool's JSON.
				if (this.toolBlocks.has(index)) this.closeToolBlock(index);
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
	}

	/** Finalize one still-open tool block into an intent, clearing its argument buffer. */
	private closeToolBlock(index: number): void {
		const block = this.toolBlocks.get(index);
		if (!block || block.type !== "toolCall") return;
		Object.assign(block, parseToolCallArguments(this.partialJson.get(index) ?? ""));
		this.partialJson.delete(index);
		this.toolBlocks.delete(index);
		this.intentIdentities.set(block.id, this.currentMessageId);
		this.intents.push(block);
	}

	/**
	 * Fork-local (2026-11-25/26): close tool blocks that never received their own
	 * content_block_stop. The CLI reuses one index across consecutive tool calls,
	 * so a block may only be finalized when the next one starts or the message
	 * ends. Either way its accumulated arguments are complete at that point.
	 */
	flushOpenBlocks(): void {
		for (const index of [...this.toolBlocks.keys()]) this.closeToolBlock(index);
		this.contentIndexes.clear();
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
				this.intentIdentities.set(block.id, this.currentMessageId);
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
		// Fork-local (2026-11-25): after a real MCP tool_use the CLI emits a
		// second message_delta with stop_reason "end_turn" (captured on a real
		// account). Never let that overwrite the toolUse signal: the turn must
		// stay held open until the bridge call is triple-matched and admitted.
		if (this.output.stopReason === "toolUse" && mapped !== "toolUse") return;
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

async function removeTurnResources(bridge: ToolBridge, files: TurnFiles): Promise<void> {
	await Promise.all([
		bridge.close(),
		rm(files.cwd, { recursive: true, force: true }),
		rm(files.privateDir, { recursive: true, force: true }),
	]);
}

/**
 * Holds the stream side of admission. A tool use is only executed after an
 * authenticated MCP request whose identity, name and arguments match the
 * streamed intent. Anything else fails closed — there is no stdout-only path.
 * With a trusted owner/session the admitted child is held for a compatible
 * continuation instead of being killed after the batch.
 */
class WorkBuddyProcess implements WorkBuddyLiveProcess {
	toolCallIds: string[] = [];
	private stderr = "";
	private closed = false;
	private stopping = false;
	private killTimer: NodeJS.Timeout | undefined;
	private signal: AbortSignal | undefined;
	private sourceCalls: ToolCall[] = [];
	private sourceComplete = false;
	/** Multi-tool batch grace: admit once all expected calls arrive, or on timeout. */
	private admissionTimer: NodeJS.Timeout | undefined;
	private admitted: PendingToolCall[] = [];
	private readonly cancelledIds = new Set<string>();
	private pendingError: string | undefined;
	private contextWindow: number | undefined;
	private readonly contextProbe: WorkBuddyContextWindowProbe;

	constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly bridge: ToolBridge,
		private readonly files: TurnFiles,
		private turn: WorkBuddyTurn,
		readonly owner: symbol,
		readonly sessionId: string | undefined,
		private readonly configuration: unknown,
		private conversation: unknown[],
	) {
		this.contextProbe = new WorkBuddyContextWindowProbe((tokens) => {
			this.contextWindow = tokens;
			this.turn.setContextWindow(tokens);
		}, turn.getMessage().model);
	}

	start(stdinLine: string, signal: AbortSignal | undefined): void {
		this.child.once("close", (code: number | null) => this.handleClose(`WorkBuddy CLI exited with code ${code}`));
		this.child.once("error", (error) => {
			console.error("WorkBuddy CLI process failed:", redactSensitive(String(error)));
			this.turn.fail(START_FAILED_MESSAGE, "error");
			this.handleClose(START_FAILED_MESSAGE);
		});
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => { this.stderr = redactSensitive((this.stderr + chunk).slice(-65_536)); });
		this.child.stdin.on("error", (error) => console.error("WorkBuddy CLI stdin closed early:", redactSensitive(String(error))));
		createInterface({ input: this.child.stdout }).on("line", (line) => {
			try { this.handleLine(line); }
			catch { this.fail("WorkBuddy CLI emitted malformed stream output"); }
		});
		this.setSignal(signal);
		// Keep stdin open: the same child may continue after admitted tool results.
		if (!this.stopping) this.child.stdin.write(`${stdinLine}\n`);
	}

	canContinue(owner: symbol, sessionId: string | undefined, configuration: unknown, messages: Message[], results: ToolResultMessage[]): boolean {
		const conversation = conversationForWorkBuddyReuse(messages);
		// Fork-local (2026-11-25): a LIVE PROCESS means a live child. Without this a
		// child that exited on its own leaves the object in the live registry, the
		// continuation writes to a dead stdin and the agent waits forever on
		// turn_start. Refuse reuse so the caller falls back to a fresh replay.
		if (this.closed || this.child.exitCode !== null || this.child.killed) return false;
		return !this.stopping && owner === this.owner && !!sessionId && sessionId === this.sessionId
			&& isDeepStrictEqual(configuration, this.configuration)
			&& isDeepStrictEqual(conversation.slice(0, this.conversation.length), this.conversation)
			&& conversation.length === this.conversation.length + this.admitted.length
			&& results.length === this.admitted.length
			&& new Set(results.map((result) => result.toolCallId)).size === results.length
			&& this.admitted.every((call) => results.some((result) => result.toolCallId === call.id && result.toolName === call.name));
	}

	continueTurn(turn: WorkBuddyTurn, messages: Message[], results: ToolResultMessage[], signal: AbortSignal | undefined): void {
		removeWorkBuddyLiveProcess(this);
		const admitted = this.admitted;
		this.admitted = [];
		this.conversation = structuredClone(conversationForWorkBuddyReuse(messages));
		this.turn = turn;
		if (this.contextWindow !== undefined) this.turn.setContextWindow(this.contextWindow);
		this.sourceComplete = this.sourceCalls.length > 0;
		this.setSignal(signal);
		if (this.stopping) return;
		for (const call of admitted) {
			const result = results.find((candidate) => candidate.toolCallId === call.id)!;
			this.bridge.resolveToolCall(call, result);
		}
		this.flushAdmissions();
	}

	kill(): void {
		removeWorkBuddyLiveProcess(this);
		if (this.stopping || this.closed) return;
		this.stopping = true;
		this.clearAdmissionTimer();
		this.contextProbe.close();
		if (!this.child.killed) this.child.kill();
		this.killTimer = setTimeout(() => { if (!this.closed) this.child.kill("SIGKILL"); }, 1000);
		this.killTimer.unref();
	}

	fail(message: string): void {
		// A parallel request may fail after the admitted slice was handed to the
		// host. Retain it for the continuation so replay cannot hide it.
		if (this.sessionId && this.turn.finished && this.toolCallIds.length > 0) this.pendingError = message;
		this.turn.fail(message, "error");
		this.kill();
		if (this.pendingError) addWorkBuddyLiveProcess(this);
	}

	consumeFailure(owner: symbol, turn: WorkBuddyTurn): boolean {
		if (owner !== this.owner || !this.pendingError) return false;
		const message = this.pendingError;
		this.pendingError = undefined;
		this.kill();
		turn.fail(message, "error");
		return true;
	}

	cancelCall(call: PendingToolCall): void {
		this.cancelledIds.add(call.id);
		// Already admitted work belongs to the host and cannot be undone. A
		// queued request must never become executable after cancellation.
		// Before admission `call.id` is the CLI identity; after admission it is
		// the tool_use id. Check both so either state cancels the right intent.
		const identity = call.identity ?? call.id;
		this.sourceCalls = this.sourceCalls.filter((intent) =>
			intent.id !== call.id && this.turn.getIntentIdentity(intent.id) !== identity);
	}

	private clearAdmissionTimer(): void {
		if (this.admissionTimer) {
			clearTimeout(this.admissionTimer);
			this.admissionTimer = undefined;
		}
	}

	/** Only authenticated MCP requests, never stdout intent alone, admit side effects. */
	flushAdmissions(force = false): void {
		admitDiag("flush-enter", {
			force, stopping: this.stopping, finished: this.turn.finished, sourceComplete: this.sourceComplete,
			pending: this.bridge.getPendingToolCalls().map((c) => ({ id: c.id, name: c.name, args: c.arguments })),
			intents: this.sourceCalls.map((c) => ({ id: c.id, name: c.name, args: c.arguments })),
		});
		if (this.stopping || this.turn.finished || !this.sourceComplete) return;
		const pending = this.bridge.getPendingToolCalls();
		if (pending.length === 0) return;
		// One CLI message can stream several tool_use intents whose MCP calls
		// reach the bridge at different times (captured: list_sessions then ls,
		// 98ms apart). Admitting the first call alone clears sourceCalls below,
		// leaving a late call with no intent to match -> the held child waits
		// forever. Give the rest of the batch a short window; on timeout admit
		// whatever arrived (a partial batch is safe -- matchAdmissions pairs by
		// identity+args, and unmatched intents are abandoned).
		if (needsAdmissionGrace(pending.length, this.sourceCalls.length, force)) {
			if (!this.admissionTimer) {
				admitDiag("grace-wait", { pending: pending.length, intents: this.sourceCalls.length });
				this.admissionTimer = setTimeout(() => {
					this.admissionTimer = undefined;
					admitDiag("grace-timeout", { pending: this.bridge.getPendingToolCalls().length, intents: this.sourceCalls.length });
					this.flushAdmissions(true);
				}, ADMISSION_GRACE_MS);
				this.admissionTimer.unref();
			}
			return;
		}
		this.clearAdmissionTimer();
		// Orphan MCP call: the CLI retried a rejected tool with a corrected call
		// but did not re-stream a tool_use, so there is no stdout intent at all.
		// The bridge already authenticated the call and checked its tool name;
		// admit it with the call's own name/args as the authoritative intent.
		// Only when NO intent exists -- any real intent keeps strict matching.
		const orphan = this.sourceCalls.length === 0;
		if (orphan) admitDiag("orphan-admit", { calls: pending.map((c) => ({ id: c.id, name: c.name })) });
		// Admit whatever MCP calls have actually reached the bridge. The CLI may
		// stream TWO tool_use intents but only route ONE through the bridge (the
		// other is handled internally); waiting for all intents to get a call
		// deadlocks the turn. matchAdmissions pairs by identity+args, so admitting
		// a subset is safe -- unmatched intents simply stay unexecuted.
		const matched = orphan
			? matchOrphanCalls(pending)
			: matchAdmissions(pending, this.sourceCalls, (id) => this.turn.getIntentIdentity(id));
		if (!matched) {
			// Keep the mismatch detail: this is a cross-process boundary and the
			// two sides' names/args/identities are the only useful evidence when a
			// CLI version silently changes its MCP transport shape.
			this.fail(`WorkBuddy CLI compatibility error: MCP call does not match its streamed tool intent (calls=${JSON.stringify(pending.map((c) => ({ id: c.id, name: c.name, args: c.arguments })))} intents=${JSON.stringify(this.sourceCalls.map((c) => ({ id: c.id, name: c.name, args: c.arguments, mid: this.turn.getIntentIdentity(c.id) })))})`);
			return;
		}
		const calls: ToolCall[] = [];
		for (const { call, intent } of matched) {
			// Rebind the queued MCP call to the streamed tool_use id so tool
			// results and held-child continuation route by the Pi call id.
			call.identity = call.id;
			call.id = intent.id;
			calls.push(intent);
		}
		// Once a batch is admitted, clear ALL intents. An unmatched intent will
		// never get a call: either the CLI handled it internally (16ed8de1), or
		// it is a stale replay of an already-answered tool (captured in the
		// teaching phase). Keeping it would block the next messageStart with
		// "moved on without admitting". The grace window above lets same-message
		// calls arrive together before we reach this point.
		admitDiag("admitted", { calls: calls.map((c) => ({ id: c.id, name: c.name })), sessionId: this.sessionId ?? null });
		this.sourceCalls = [];
		this.admitted = pending;
		this.toolCallIds = calls.map((call) => call.id);
		this.turn.admit(calls);
		this.conversation.push(...structuredClone(conversationForWorkBuddyReuse([this.turn.getMessage()])));
		if (this.sessionId) addWorkBuddyLiveProcess(this);
		else this.kill(); // No trusted scope: return the batch, then use fresh replay.
	}

	private readonly abort = (): void => {
		this.turn.fail(ABORT_MESSAGE, "aborted");
		this.kill();
	};

	private setSignal(signal: AbortSignal | undefined): void {
		this.signal?.removeEventListener("abort", this.abort);
		this.signal = signal;
		signal?.addEventListener("abort", this.abort, { once: true });
		if (signal?.aborted) this.abort();
	}

	handleLine(line: string): void {
		if (this.stopping || !line.trim()) return;
		this.contextProbe.handle(line);
		const event = parseCliLine(line);
		if (!event) return;

		if (event.type === "toolResults") {
			// A tool_result for an intent that never got an MCP call means the CLI
			// handled that tool itself (captured: a probe intent echoed a result
			// with pending=[] -- no bridge call ever arrived). Drop just that
			// intent; failing the whole turn here would kill the teaching flow.
			// Only authenticated MCP calls can be admitted (unchanged), and an
			// intent whose call is merely late stays until the grace timeout.
			const echoed = event.ids;
			if (echoed.length && this.sourceCalls.some((call) => echoed.includes(call.id))) {
				admitDiag("abandon-on-result", { ids: echoed, kept: this.sourceCalls.filter((c) => !echoed.includes(c.id)).map((c) => c.name) });
				this.sourceCalls = this.sourceCalls.filter((call) => !echoed.includes(call.id));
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
			// The CLI may omit content_block_stop for later tool blocks in the same
			// message; message_stop has arrived, so their arguments are complete.
			this.turn.flushOpenBlocks();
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

	private handleClose(message: string): void {
		if (this.closed) return;
		this.closed = true;
		// A closed child can never serve a continuation; mark it so a later
		// admission/continuation cannot mistake this object for a live process.
		this.stopping = true;
		this.clearAdmissionTimer();
		this.contextProbe.close();
		clearTimeout(this.killTimer);
		removeWorkBuddyLiveProcess(this);
		if (this.pendingError) addWorkBuddyLiveProcess(this);
		this.signal?.removeEventListener("abort", this.abort);
		if (this.stderr.trim()) console.error("WorkBuddy CLI stderr:", this.stderr.trim());
		this.turn.fail(message, "error");
		removeTurnResources(this.bridge, this.files).catch((error: unknown) => {
			console.error("WorkBuddy CLI cleanup failed:", redactSensitive(String(error)));
		});
	}
}

function continueLiveProcess(
	turn: WorkBuddyTurn,
	owner: symbol,
	sessionId: string | undefined,
	configuration: unknown,
	messages: Message[],
	signal: AbortSignal | undefined,
): boolean {
	const assistantIndex = messages.findLastIndex((message) => message.role === "assistant");
	const assistant = messages[assistantIndex];
	if (assistant?.role !== "assistant") return false;
	const ids = assistant.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []);
	const process = getWorkBuddyLiveProcess(ids, owner, sessionId);
	if (!(process instanceof WorkBuddyProcess)) return false;
	if (process.consumeFailure(owner, turn)) return true;
	const trailing = messages.slice(assistantIndex + 1);
	const results = trailing.filter((message): message is ToolResultMessage => message.role === "toolResult");
	if (trailing.length !== results.length || !process.canContinue(owner, sessionId, configuration, messages, results)) {
		process.kill();
		return false;
	}
	process.continueTurn(turn, messages, results, signal);
	return true;
}

async function startProcess(
	runCli: RunWorkBuddyCli,
	turn: WorkBuddyTurn,
	model: Model<Api>,
	context: { messages: Message[] },
	options: SimpleStreamOptions | undefined,
	owner: symbol,
	configuration: unknown,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	if (options?.signal?.aborted) { turn.fail(ABORT_MESSAGE, "aborted"); return; }
	const input = toCliInput(context.messages);
	// Fork-local (2026-11-25): prompts teach bare tool names while the CLI wires
	// them as mcp__learnharness__<name>. State the real callable names so the
	// model can map prompt names to MCP names. The deeper cause of the DSML-text
	// symptom was `--tools ""` stripping the tools array (fixed in toWorkBuddyArgs).
	const systemPrompt = withMcpToolNaming(input.systemPrompt, input.tools.length);
	let processObj: WorkBuddyProcess | undefined;
	const bridge = await createToolBridge(input.tools, {
		onCall: () => processObj?.flushAdmissions(),
		onError: (error) => processObj?.fail(error.message),
		onCancel: (call) => processObj?.cancelCall(call),
	}, WORKBUDDY_IDENTITY_KEY);
	let files: TurnFiles;
	try {
		files = await createTurnFiles(systemPrompt, bridge.mcpConfig);
	} catch (error) {
		await bridge.close();
		throw error;
	}
	if (options?.signal?.aborted) {
		turn.fail(ABORT_MESSAGE, "aborted");
		await removeTurnResources(bridge, files);
		return;
	}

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
		await removeTurnResources(bridge, files);
		throw error;
	}
	if (!child) {
		turn.fail(`${WorkBuddyCliError.CliNotFound} — ${WORKBUDDY_CLI_PATH_HINT}`, "error");
		await removeTurnResources(bridge, files);
		return;
	}

	processObj = new WorkBuddyProcess(
		child, bridge, files, turn, owner, options?.sessionId, configuration,
		structuredClone(conversationForWorkBuddyReuse(context.messages)),
	);
	processObj.start(toStreamJsonLine(input.userContent), options?.signal);
}

export function createWorkBuddyStreamFunction(runCli: RunWorkBuddyCli): StreamFunction<Api, SimpleStreamOptions> {
	const owner = Symbol("workbuddy-cli stream owner");
	return (model, context, options) => {
		const stream = createAssistantMessageEventStream();
		const harnessToolNames = new Set(getCurrentTools(context.messages).map((tool) => tool.name));
		const turn = new WorkBuddyTurn(stream, model, harnessToolNames);
		const env = toWorkBuddyEnv();
		// An existing child must not retain stale auth/routing after env changes.
		const configuration = {
			request: configurationForWorkBuddyReuse(model, context.messages, toEffort(options?.reasoning)),
			env,
		};
		if (continueLiveProcess(turn, owner, options?.sessionId, configuration, context.messages, options?.signal)) return stream;
		startProcess(runCli, turn, model, context, options, owner, configuration, env).catch((error: unknown) => {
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
