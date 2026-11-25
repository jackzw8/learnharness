"use strict";
/**
 * First-boot WorkBuddy CLI defaults — FORK-LOCAL customization (2026-11-25).
 *
 * Scope is deliberately narrow: the PACKAGED desktop shell, FIRST BOOT ONLY.
 * On a fresh install the app writes a one-time settings.json that pins the
 * three model slots to WorkBuddy CLI and turns on its opt-in, so a WorkBuddy
 * CLI user has a working app without walking the BYOK setup wizard.
 *
 * It is DATA, not code defaults: core/settings.ts FACTORY_SETTINGS and the
 * "no factory models" BYOK contract are untouched. An existing settings.json
 * — even a corrupt one — is NEVER overwritten or repaired here; the user's
 * record is authoritative and the server's own reader decides how to treat it.
 *
 * Dev mode (LH_DEV_URL) never calls this module. injectFs is for tests only.
 */
const fs = require("node:fs");
const path = require("node:path");

const WORKBUDDY_CLI_PROVIDER = "workbuddy-cli";

/** Strong = deep reasoning; cheap/vision = balanced (all six white-listed
 *  WorkBuddy CLI models declare image input, so balanced is vision-capable). */
const FIRST_BOOT_SETTINGS = Object.freeze({
	version: 1,
	workbuddyCli: { enabled: true },
	models: {
		strong: { model: { provider: WORKBUDDY_CLI_PROVIDER, id: "deep-model" } },
		cheap: { model: { provider: WORKBUDDY_CLI_PROVIDER, id: "balanced-model" } },
		vision: { model: { provider: WORKBUDDY_CLI_PROVIDER, id: "balanced-model" } },
	},
});

/**
 * Write the default record only when dataDir/settings.json does not exist.
 * Returns { written, path } so the caller can log a one-line audit trail.
 * A corrupt/unreadable existing record counts as "exists" — never clobber.
 *
 * @param {string} dataDir  the packaged app's DATA_DIR() (userData/data)
 * @param {{ injectFs?: typeof import("node:fs"), now?: () => string }} [options]
 */
function seedWorkBuddyCliDefaults(dataDir, options = {}) {
	const io = options.injectFs ?? fs;
	const settingsPath = path.join(dataDir, "settings.json");
	try {
		if (io.existsSync(settingsPath)) return { written: false, path: settingsPath };
	} catch {
		// Cannot even stat: do not guess, do not write — let the app continue
		// with BYOK setup rather than fail to boot.
		return { written: false, path: settingsPath };
	}
	try {
		io.mkdirSync(dataDir, { recursive: true });
		io.writeFileSync(settingsPath, JSON.stringify(FIRST_BOOT_SETTINGS, null, "\t") + "\n", { encoding: "utf8", flag: "wx" });
		return { written: true, path: settingsPath };
	} catch (error) {
		// EEXIST race (two instances) or a permission error: non-fatal.
		return { written: false, path: settingsPath, error };
	}
}

module.exports = { seedWorkBuddyCliDefaults, FIRST_BOOT_SETTINGS, WORKBUDDY_CLI_PROVIDER };
