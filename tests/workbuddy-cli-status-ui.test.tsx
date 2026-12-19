import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { WorkBuddyCliInstallationStatus, workbuddyCliAuthLabel, workbuddyCliStatusLabel } from "../components/settings/workbuddy-cli-status.tsx";
import { ConnectionRow } from "../components/settings/connection-controls.tsx";
import { useModelCatalog } from "../components/model-catalog.ts";
import type { WorkBuddyCliStatus, WorkBuddyCliAuthStatus } from "../src/core/contracts/workbuddy-cli.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
	CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
const originalFetch = globalThis.fetch;
let root: Root | undefined, host: HTMLDivElement | undefined;
const EXE = "C:\\cli\\codebuddy.exe";
const status = (state: WorkBuddyCliStatus["state"], version: string | null = null): WorkBuddyCliStatus => ({ state, version, minimumVersion: "2.176.0" });
const button = () => document.querySelector<HTMLButtonElement>('[data-testid="workbuddy-cli-check-again"]')!;
const toggle = () => document.querySelector<HTMLButtonElement>('[role="switch"]')!;
const label = () => document.querySelector('[data-testid="workbuddy-cli-version-state"]')?.textContent;
const authLabel = () => document.querySelector('[data-testid="workbuddy-cli-auth-state"]')?.textContent;
const loginButton = () => document.querySelector<HTMLButtonElement>('[data-testid="workbuddy-cli-login"]')!;

function fixture(
	probe: (init?: RequestInit) => Promise<Response>,
	enabled = true,
	failSave = false,
	auth: WorkBuddyCliAuthStatus = { state: "not-logged-in" },
) {
	const calls: string[] = [];
	let on = enabled;
	let exePath = on ? EXE : "";
	globalThis.fetch = (async (url, init) => {
		calls.push(`${init?.method ?? "GET"} ${url}`);
		const settings = () => ({ version: 1, workbuddyCli: { enabled: on, exePath } });
		if (url === "/api/settings") return Response.json({ settings: settings() });
		if (url === "/api/settings/workbuddyCli") {
			assert.equal(init?.method, "PUT"); assert.equal(new Headers(init.headers).get("Content-Type"), "application/json");
			if (failSave) return new Response(null, { status: 500 });
			const body = JSON.parse(String(init.body)) as { enabled: boolean; exePath?: string };
			on = body.enabled;
			exePath = typeof body.exePath === "string" ? body.exePath : "";
			return Response.json({ settings: settings() });
		}
		if (url === "/api/models") return Response.json({ models: on ? [{ provider: "workbuddy-cli", id: "balanced-model" }] : [] });
		if (url === "/api/workbuddy-cli/auth-status") return Response.json(auth);
		if (url === "/api/workbuddy-cli/login") return Response.json({ started: true, pid: 1 });
		assert.equal(url, "/api/workbuddy-cli");
		assert.equal(init?.cache, "no-store");
		assert.equal(new Headers(init?.headers).get("x-learnharness-workbuddy-cli"), "1");
		return probe(init);
	}) as typeof fetch;
	return calls;
}
async function mount(extra?: React.ReactNode) {
	host = document.createElement("div"); document.body.append(host); root = createRoot(host);
	await act(async () => root!.render(<><WorkBuddyCliInstallationStatus />{extra}</>));
}
afterEach(async () => {
	await act(async () => root?.unmount()); host?.remove(); root = undefined; host = undefined;
	globalThis.fetch = originalFetch;
});

test("initial render is collapsed and off, with no setup prose or version probe action", () => {
	const html = renderToStaticMarkup(<WorkBuddyCliInstallationStatus />);
	assert.match(html, /WorkBuddy CLI/); assert.match(html, /aria-checked="false"/);
	assert.equal((html.match(/<button/g) ?? []).length, 1);
	assert(!html.includes("Check again")); assert(!html.includes("sign in")); assert(!html.includes("EXE path"));
});

test("off by default; enabling persists without probing and reveals path/version/login rows", async () => {
	const calls = fixture(async () => Response.json(status("not-found")), false);
	await mount();
	assert.equal(toggle().getAttribute("aria-checked"), "false"); assert(!button());
	assert.deepEqual(calls, ["GET /api/settings"]);
	await act(async () => toggle().click());
	assert.equal(toggle().getAttribute("aria-checked"), "true");
	assert.equal(label(), "Version could not be checked");
	assert(!calls.includes("GET /api/workbuddy-cli"), "no automatic version probe on enable");
	assert.ok(loginButton());
	assert.ok(document.querySelector('[data-testid="workbuddy-cli-exe-path-input"]'));
	assert.match(document.body.textContent ?? "", /Download the native CodeBuddy CLI exe/);
	assert.match(document.body.textContent ?? "", /Credentials stay in this app's userData/);
	await act(async () => toggle().click());
	assert.equal(toggle().getAttribute("aria-checked"), "false"); assert(!button()); assert.equal(label(), undefined);
	assert.equal(calls.filter((call) => call === "GET /api/workbuddy-cli").length, 0);
});

test("not-found state shows an actionable EXE hint after Check again", async () => {
	fixture(async () => Response.json(status("not-found")));
	await mount();
	await act(async () => button().click());
	assert.equal(label(), "Not found");
	const hint = document.querySelector<HTMLElement>('[data-testid="workbuddy-cli-path-hint"]');
	assert(hint, "EXE hint must be visible when the configured EXE could not be checked");
	assert.match(hint!.textContent ?? "", /EXE/);
	assert.match(hint!.textContent ?? "", /Check again/);
});

test("healthy state hides the EXE hint", async () => {
	fixture(async () => Response.json(status("meets-minimum", "2.185.0")));
	await mount();
	await act(async () => button().click());
	assert(!document.querySelector('[data-testid="workbuddy-cli-path-hint"]'));
});

test("recheck matches Connect styling", async () => {
	fixture(async () => Response.json(status("not-found"))); await mount();
	const row = (action: string) => parseHTML(renderToStaticMarkup(<ConnectionRow label="Fixture" action={action} disabled={false} onAction={() => {}} />)).document.querySelector("button")!;
	assert.equal(button().getAttribute("class"), row("Connect").getAttribute("class"));
	assert.equal(button().getAttribute("data-variant"), "outline");
});

for (const [value, text] of [
	[status("not-found"), "Not found"],
	[status("meets-minimum", "2.185.0"), "Version 2.185.0 · meets minimum"],
	[status("update-required", "2.175.0"), "Version 2.175.0 · update required"],
	[status("version-unchecked"), "Version could not be checked"],
] as const) test(`installation display: ${text}`, () => assert.equal(workbuddyCliStatusLabel(value), text));

for (const [value, text] of [
	[{ state: "not-configured" }, "EXE path not configured"],
	[{ state: "not-logged-in" }, "Not logged in"],
	[{ state: "logged-in" }, "Logged in"],
	[{ state: "logged-in", account: { userId: "u-1" } }, "Logged in: u-1"],
	[{ state: "logged-in", account: { nickname: "张三", enterpriseName: "某企业" } }, "Logged in: 张三 (某企业)"],
	[{ state: "unknown" }, "Login status could not be read"],
] as const) test(`auth display: ${text}`, () => assert.equal(workbuddyCliAuthLabel(value), text));

test("no probe on mount; outlined Check again refreshes only installation/version", async () => {
	let probes = 0;
	const calls = fixture(async () => Response.json(++probes === 1 ? status("not-found") : status("meets-minimum", "2.185.0")));
	await mount();
	assert.equal(label(), "Version could not be checked");
	assert.equal(probes, 0);
	await act(async () => button().click()); assert.equal(label(), "Not found");
	await act(async () => button().click()); assert.equal(label(), "Version 2.185.0 · meets minimum");
	assert.equal(calls.filter((call) => call === "GET /api/workbuddy-cli").length, 2);
});

test("failed opt-in save stays collapsed/off and never probes", async () => {
	const calls = fixture(async () => assert.fail("must not probe"), false, true);
	await mount(); await act(async () => toggle().click());
	assert.equal(toggle().getAttribute("aria-checked"), "false"); assert(!button());
	assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Could not save/);
	assert(!calls.includes("GET /api/workbuddy-cli"));
});

test("slow check disables recheck; switching off aborts pending version work", async () => {
	let signal: AbortSignal | null | undefined;
	let resolve!: (response: Response) => void;
	fixture((init) => { signal = init?.signal; return new Promise<Response>((done) => { resolve = done; }); });
	await mount();
	assert.equal(label(), "Version could not be checked");
	assert(!button().disabled);
	await act(async () => button().click());
	assert.equal(label(), "Checking…"); assert(button().disabled);
	await act(async () => toggle().click()); assert(signal?.aborted); assert(!button());
	await act(async () => resolve(Response.json(status("meets-minimum", "2.185.0")))); assert.equal(label(), undefined);
});

for (const failure of ["network", "http", "payload"] as const) test(`${failure} failure never retains a stale meets-minimum status`, async () => {
	let calls = 0;
	fixture(async () => {
		if (++calls === 1) return Response.json(status("meets-minimum", "2.185.0"));
		if (failure === "network") throw new Error("offline");
		return failure === "http" ? new Response(null, { status: 503 }) : Response.json({ state: "authenticated" });
	});
	await mount();
	await act(async () => button().click()); assert.equal(label(), "Version 2.185.0 · meets minimum");
	await act(async () => button().click()); assert.equal(label(), "Version could not be checked"); assert(!button().disabled);
});

test("logged-in account name is displayed as user data", async () => {
	fixture(async () => Response.json(status("not-found")), true, false, { state: "logged-in", account: { nickname: "张三", enterpriseName: "某企业" } });
	await mount();
	assert.equal(authLabel(), "Logged in: 张三 (某企业)");
	assert.equal(loginButton().textContent, "Sign in again");
});

function CatalogReader() {
	const { catalog } = useModelCatalog();
	return <span data-testid="cli-catalog-models">{catalog?.models.map((m) => `${m.provider}:${m.id}`).join(",") ?? "loading"}</span>;
}
test("persisted toggle updates shared model availability in both directions", async () => {
	fixture(async () => Response.json(status("not-found")), false);
	await mount(<CatalogReader />);
	const models = () => document.querySelector('[data-testid="cli-catalog-models"]')?.textContent;
	assert.equal(models(), "");
	await act(async () => toggle().click()); assert.equal(models(), "workbuddy-cli:balanced-model");
	await act(async () => toggle().click()); assert.equal(models(), "");
});
