/**
 * S4: best-effort effective context budget for WorkBuddy CLI.
 *
 * Real v2.185.0 stream-json output (2026-11-23 observation) has no positive
 * budget field: `result.modelUsage[model].contextWindow` is 0 and usage_update
 * carries only `codebuddy.ai/contextUsed`. There is no `get_context_usage`
 * control request in the CLI dist, unlike Claude Code. So this probe is
 * passive: it never sends control requests, never spends a model request, and
 * reports a budget only when the CLI actually emits a positive integer.
 * Missing/malformed/zero metadata stays unknown; dollar cost is never derived.
 */

type BudgetCarrier = { contextWindow?: unknown };

type RawLine = {
	contextWindow?: unknown;
	usage?: BudgetCarrier;
	modelUsage?: Record<string, BudgetCarrier | undefined>;
	_meta?: Record<string, unknown> | undefined;
};

function validBudget(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Extract an effective budget without guessing from token usage or prices.
 * When the current model is known, a `modelUsage` entry for a different model
 * is never borrowed — that would attribute another model's budget to this one. */
export function contextWindowFromValue(value: unknown, model?: string): number | undefined {
	if (!value || typeof value !== "object") return undefined;
	const line = value as RawLine;
	const meta = line._meta;
	const fromMeta = validBudget(meta?.["codebuddy.ai/contextWindow"] ?? meta?.["workbuddy.ai/contextWindow"]);
	if (fromMeta !== undefined) return fromMeta;
	const direct = validBudget(line.contextWindow) ?? validBudget(line.usage?.contextWindow);
	if (direct !== undefined) return direct;
	if (!model) {
		for (const entry of Object.values(line.modelUsage ?? {})) {
			const fromModel = validBudget(entry?.contextWindow);
			if (fromModel !== undefined) return fromModel;
		}
		return undefined;
	}
	return validBudget(line.modelUsage?.[model]?.contextWindow);
}

export function contextWindowFromLine(line: string, model?: string): number | undefined {
	try { return contextWindowFromValue(JSON.parse(line), model); }
	catch { return undefined; }
}

export class WorkBuddyContextWindowProbe {
	private last: number | undefined;
	private closed = false;

	constructor(private readonly onWindow: (tokens: number) => void, private readonly model?: string) {}

	/** Consume one stdout line before normal event parsing. */
	handle(line: string): void {
		if (this.closed) return;
		const tokens = contextWindowFromLine(line, this.model);
		if (tokens === undefined || tokens === this.last) return;
		this.last = tokens;
		this.onWindow(tokens);
	}

	close(): void { this.closed = true; }
}
