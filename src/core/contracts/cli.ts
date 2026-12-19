import { CLAUDE_CODE_PROVIDER } from "./claude-code.ts";
import { WORKBUDDY_CLI_PROVIDER } from "./workbuddy-cli.ts";
import { ANTIGRAVITY_PROVIDER } from "./antigravity.ts";

/** Providers whose billing and context budget belong to an external CLI,
 * not to LearnHarness' catalog or price table. */
export const EXTERNAL_CLI_PROVIDERS: ReadonlySet<string> = new Set([CLAUDE_CODE_PROVIDER, WORKBUDDY_CLI_PROVIDER, ANTIGRAVITY_PROVIDER]);

export function isExternalCliProvider(provider: string | undefined): boolean {
	return !!provider && EXTERNAL_CLI_PROVIDERS.has(provider);
}

/** `provider:model` identity used by turns and session reports. */
export function isExternalCliModel(model: string | undefined): boolean {
	if (!model) return false;
	const colon = model.indexOf(":");
	return colon > 0 && isExternalCliProvider(model.slice(0, colon));
}
