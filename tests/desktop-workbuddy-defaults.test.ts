/** Fork-local first-boot defaults (2026-11-25): the packaged shell writes a
 *  WorkBuddy CLI settings.json ONCE, on a fresh install, and never clobbers
 *  an existing user record. Pure CJS module — no Electron, no real data dir. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import * as nodePath from "node:path";

const require = createRequire(import.meta.url);
const { seedWorkBuddyCliDefaults, FIRST_BOOT_SETTINGS, WORKBUDDY_CLI_PROVIDER } = require("../electron/workbuddy-defaults.cjs") as {
	seedWorkBuddyCliDefaults: (dataDir: string, options?: { injectFs?: unknown }) => { written: boolean; path: string; error?: unknown };
	FIRST_BOOT_SETTINGS: Record<string, unknown>;
	WORKBUDDY_CLI_PROVIDER: string;
};

type MemFs = {
	files: Map<string, string>;
	existsSync(p: string): boolean;
	mkdirSync(p: string, opts?: unknown): void;
	writeFileSync(p: string, data: string, opts?: unknown): void;
};
/** Normalize to the OS-native form used by node:path.join inside the module. */
const norm = (p: string) => nodePath.normalize(p);
function memFs(existing?: Record<string, string>): MemFs {
	const files = new Map(Object.entries(existing ?? {}).map(([p, v]) => [norm(p), v]));
	return {
		files,
		existsSync: (p) => files.has(norm(p)),
		mkdirSync: () => {},
		writeFileSync: (p, data, opts) => {
			const key = norm(p);
			if ((opts as { flag?: string } | undefined)?.flag === "wx" && files.has(key)) throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
			files.set(key, data);
		},
	};
}
const settingsKey = (dir: string) => norm(nodePath.join(dir, "settings.json"));

describe("first-boot WorkBuddy CLI defaults", () => {
	it("pins all three slots to WorkBuddy CLI and turns on the opt-in", () => {
		assert.equal(WORKBUDDY_CLI_PROVIDER, "workbuddy-cli");
		const models = FIRST_BOOT_SETTINGS.models as Record<"strong" | "cheap" | "vision", { model: { provider: string; id: string } }>;
		assert.equal((FIRST_BOOT_SETTINGS.workbuddyCli as { enabled: boolean }).enabled, true);
		assert.deepEqual(
			{ strong: models.strong.model.id, cheap: models.cheap.model.id, vision: models.vision.model.id },
			{ strong: "deep-model", cheap: "balanced-model", vision: "balanced-model" },
		);
		for (const slot of Object.values(models)) assert.equal(slot.model.provider, WORKBUDDY_CLI_PROVIDER);
	});

	it("writes a settings.json on a fresh data dir", () => {
		const fs = memFs();
		const result = seedWorkBuddyCliDefaults("C:/data", { injectFs: fs });
		assert.equal(result.written, true);
		const written = JSON.parse(fs.files.get(settingsKey("C:/data"))!);
		assert.deepEqual(written, JSON.parse(JSON.stringify(FIRST_BOOT_SETTINGS)));
	});

	it("never overwrites an existing settings.json (even a corrupt one)", () => {
		for (const existing of ['{"version":1,"models":{"strong":{"model":{"provider":"openai","id":"gpt"}}}}', "not json at all"]) {
			const fs = memFs({ [settingsKey("C:/data")]: existing });
			const result = seedWorkBuddyCliDefaults("C:/data", { injectFs: fs });
			assert.equal(result.written, false);
			assert.equal(fs.files.get(settingsKey("C:/data")), existing);
		}
	});

	it("does not fail the boot when the write is denied", () => {
		const fs = memFs();
		fs.writeFileSync = () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); };
		const result = seedWorkBuddyCliDefaults("C:/data", { injectFs: fs });
		assert.equal(result.written, false);
		assert.ok(result.error);
	});

	it("does not clobber a file created concurrently (wx flag)", () => {
		const fs = memFs();
		const original = fs.writeFileSync.bind(fs);
		fs.writeFileSync = (p, data, opts) => {
			const key = norm(p);
			if (key.endsWith("settings.json") && !fs.files.has(key)) fs.files.set(key, "other-writer");
			original(p, data, opts);
		};
		const result = seedWorkBuddyCliDefaults("C:/data", { injectFs: fs });
		assert.equal(result.written, false);
		assert.equal(fs.files.get(settingsKey("C:/data")), "other-writer");
	});
});
