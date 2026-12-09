import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { StatsBar as StatsBarBase } from "../components/stats-bar.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
function StatsBar(props: React.ComponentProps<typeof StatsBarBase>) { return <InteractionLayersProvider><StatsBarBase {...props} /></InteractionLayersProvider>; }
import { WORKBUDDY_CLI_FALLBACK_MODELS } from "../src/agent/workbuddy-cli/provider.ts";
import { toModelDto } from "../src/server/model-catalog.ts";
import type { ModelCatalogResponse, TurnUsage } from "../src/core/index.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
	CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
const originalFetch = globalThis.fetch;
let root: Root | undefined, host: HTMLDivElement | undefined;
afterEach(async () => { await act(async () => root?.unmount()); host?.remove(); root = undefined; globalThis.fetch = originalFetch; });

test("WorkBuddy CLI context is numeric only when reported; unknown stays usage-only and unpriced", async () => {
	const catalog: ModelCatalogResponse = { models: WORKBUDDY_CLI_FALLBACK_MODELS.map(toModelDto), providers: [],
		slots: { strong: null, cheap: null, vision: null }, defaults: null,
		rolePins: { researcher: null, demoBuilder: null, visualMaker: null, extractor: null, auditor: null, sideQuestion: null } };
	globalThis.fetch = (async (url) => {
		if (url === "/api/models") return Response.json(catalog);
		if (url === "/api/settings") return Response.json({ settings: { models: {} } });
		if (url === "/api/chats/cli-session") return Response.json({ settings: { model: { provider: "workbuddy-cli", id: "balanced-model" } } });
		throw new Error(`unexpected request ${url}`);
	}) as typeof fetch;
	host = document.createElement("div"); document.body.append(host); root = createRoot(host);
	const turn: TurnUsage = { id: "cli-turn", messageId: "cli-message", model: "workbuddy-cli:balanced-model", at: "2026-11-23T00:00:00Z",
		steps: [{ inputTokens: 42000, outputTokens: 1, cacheReadTokens: undefined, cacheWriteTokens: undefined, reasoningTokens: undefined }] };
	const render = (window: { model: string; tokens: number } | null) => root!.render(<StatsBar chatId="cli-session" turns={[turn]} contextTokens={42000} cliContextWindow={window} />);
	await act(async () => render({ model: "workbuddy-cli:balanced-model", tokens: 200000 }));
	assert.equal(document.querySelector('[data-testid="stats-context"]')?.textContent, "42k / 200k");
	assert.equal(document.querySelector('[data-testid="stats-cost"]')?.textContent, "CLI", "CLI billing, never a fake $0");
	const summary = document.querySelector<HTMLButtonElement>('[data-testid="stats-summary"]')!;
	await act(async () => summary.click());
	assert.match(document.querySelector('[data-testid="stats-detail"]')?.textContent ?? "", /Window reported by WorkBuddy CLI; may be lower for auto-compaction\./);
	assert.equal(document.querySelector('[data-testid="stats-detail"] li > span:last-child > span:last-child')?.textContent, "CLI");
	await act(async () => render(null));
	assert.equal(document.querySelector('[data-testid="stats-context"]')?.textContent, "42k", "missing budget is unknown, not a catalog placeholder");
	await act(async () => render({ model: "workbuddy-cli:deep-model", tokens: 1000000 }));
	assert.equal(document.querySelector('[data-testid="stats-context"]')?.textContent, "42k", "another model cannot supply this session's denominator");
});
