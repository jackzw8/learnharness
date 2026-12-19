/**
 * WorkBuddy CLI opt-in: default off, strict section writes, availability and
 * background admission gate. Synthetic PATH marker only — no CLI is executed.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { after, type TestContext } from "node:test";

const testData = mkdtempSync(join(tmpdir(), "lh-workbuddy-opt-in-data-"));
process.env.LH_DATA_DIR = testData;
after(() => rmSync(testData, { recursive: true, force: true }));
const { SETTINGS_FILE } = await import("../config.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { sanitizeUserSettings, providerKeyMissing } = await import("../src/core/settings.ts");
const { parseWorkBuddyCliSettingsBody } = await import("../src/server/settings-body.ts");
const { workbuddyCliAvailable, workbuddyCliEnabled } = await import("../src/server/workbuddy-cli-config.ts");
const { workbuddyCliInstallationResponse } = await import("../src/server/workbuddy-cli.ts");
const { modelCatalog, validateModelsSettings } = await import("../src/server/model-catalog.ts");
const { providerKeyPresent } = await import("../src/server/keys.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { createJobRunner } = await import("../src/agent/subagents/runner.ts");
const { WORKBUDDY_CLI_FALLBACK_MODELS } = await import("../src/agent/workbuddy-cli/provider.ts");
const { WORKBUDDY_CLI_PROVIDER } = await import("../src/agent/workbuddy-cli/constants.ts");
const { piModels } = await import("../src/agent/models.ts");

test("the registered provider is reachable through the shared engine catalog", () => {
	const models = piModels();
	assert.ok(models.getProvider(WORKBUDDY_CLI_PROVIDER));
	assert.equal(models.getModels(WORKBUDDY_CLI_PROVIDER).length, WORKBUDDY_CLI_FALLBACK_MODELS.length);
});

function setup(t: TestContext): string {
	const previous = readSettings();
	const path = process.env.PATH;
	const dir = mkdtempSync(join(tmpdir(), "workbuddy-opt-in-"));
	// Never executed: only the configured-EXE path validator sees this marker.
	const exePath = join(dir, process.platform === "win32" ? "codebuddy.exe" : "codebuddy");
	writeFileSync(exePath, "", { mode: 0o755 });
	process.env.PATH = `${dir}${delimiter}${path ?? ""}`;
	t.after(() => {
		if (previous) writeSettings(previous); else rmSync(SETTINGS_FILE, { force: true });
		if (path === undefined) delete process.env.PATH; else process.env.PATH = path;
		rmSync(dir, { recursive: true, force: true });
	});
	writeSettings({ version: 1 });
	return exePath;
}
async function save(body: unknown) {
	return PUT(new Request("http://test/api/settings/workbuddyCli", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		{ params: Promise.resolve({ section: "workbuddyCli" }) });
}

test("opt-in parses strictly and malformed stored values never enable the CLI", () => {
	assert.deepEqual(parseWorkBuddyCliSettingsBody({}), { ok: true, settings: {} });
	assert.deepEqual(parseWorkBuddyCliSettingsBody({ enabled: true, ignored: true }), { ok: true, settings: { enabled: true } });
	assert.deepEqual(parseWorkBuddyCliSettingsBody({ enabled: false }), { ok: true, settings: { enabled: false } });
	for (const raw of [true, null, [], "on", { enabled: "true" }, { enabled: 1 }]) assert.equal(parseWorkBuddyCliSettingsBody(raw).ok, false);
	for (const raw of [null, [], true, "on", { enabled: "true" }, { enabled: 1 }]) {
		assert.notEqual(sanitizeUserSettings({ version: 1, workbuddyCli: raw })?.workbuddyCli?.enabled, true);
	}
	assert.equal(sanitizeUserSettings({ version: 1 })?.workbuddyCli, undefined);
});

test("default off even with a configured EXE; section writes toggle availability but preserve saved pins and unrelated settings", async (t) => {
	const exePath = setup(t);
	const models = { strong: { model: { provider: WORKBUDDY_CLI_PROVIDER, id: "balanced-model" } }, cheap: { model: { provider: WORKBUDDY_CLI_PROVIDER, id: "deep-model" } } };
	writeSettings({ version: 1, models, graph: { enabled: false }, futureSection: { keep: 1 }, workbuddyCli: { exePath } });
	assert.equal(workbuddyCliEnabled(), false); assert.equal(workbuddyCliAvailable(), false);
	assert.equal(providerKeyPresent(WORKBUDDY_CLI_PROVIDER), false);
	assert(!modelCatalog().models.some((m) => m.provider === WORKBUDDY_CLI_PROVIDER));
	assert.equal((await save({ enabled: true, exePath })).status, 200);
	assert.equal(workbuddyCliEnabled(), true); assert.equal(workbuddyCliAvailable(), true);
	assert.equal(modelCatalog().models.filter((m) => m.provider === WORKBUDDY_CLI_PROVIDER).length, WORKBUDDY_CLI_FALLBACK_MODELS.length);
	assert.equal((await save({ enabled: false, exePath })).status, 200);
	assert.equal(workbuddyCliAvailable(), false);
	assert(!modelCatalog().models.some((m) => m.provider === WORKBUDDY_CLI_PROVIDER));
	assert.deepEqual(readSettings()?.models, models);
	assert.deepEqual(readSettings()?.graph, { enabled: false });
	assert.deepEqual(readSettings()?.futureSection, { keep: 1 });
	assert.equal(validateModelsSettings(models, models).ok, true, "saved unavailable pins remain repairable, not silently removed");
	assert.equal((await save({ enabled: "true" })).status, 400); assert.equal(workbuddyCliEnabled(), false);
	assert.equal((await save({})).status, 200); assert.equal(workbuddyCliEnabled(), false);
});

test("off cannot launch a version probe even through an otherwise authorized HTTP request", async (t) => {
	setup(t);
	const request = new Request("http://test/api/workbuddy-cli", { headers: { "x-learnharness-workbuddy-cli": "1" } });
	const response = await workbuddyCliInstallationResponse(request, async () => assert.fail("disabled CLI must not execute"));
	assert.equal(response.status, 403);
});

test("a saved CLI background job is refused before model execution while opt-in is off", async (t) => {
	setup(t);
	const chat = chatStore.createChat("WorkBuddy CLI opt-in job fixture");
	t.after(() => { jobStore.deleteJobsForChat(chat.id); chatStore.deleteChat(chat.id); });
	const job = jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: "workbuddy-off-job" });
	let calls = 0;
	const runner = createJobRunner({ chatStore, jobStore, deliver: async () => {},
		engineFor: () => ({ model: WORKBUDDY_CLI_FALLBACK_MODELS[0]!, streamFn: () => { calls++; assert.fail("must not run a disabled CLI model"); } }),
		providerKeyMissing: (provider, tier) => providerKeyPresent(provider) ? null : providerKeyMissing(provider, [tier]),
	});
	await runner.runJob(job.id, { question: "Synthetic fixture only" });
	assert.equal(calls, 0);
	const refused = jobStore.getJob(job.id)!;
	assert.equal(refused.status, "error");
	assert.match(JSON.stringify(refused.result), /Enable and set it up in Settings/);
	assert(!JSON.stringify(refused.result).includes("add one in Settings → Keys"));
});
