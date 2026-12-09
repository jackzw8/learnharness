/**
 * Self-use Chinese UI patch: dictionary scope and locale storage.
 * The patch translates framework labels only — teaching content can never
 * be in the map, and whole-string matching keeps that boundary hard.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { translateUiText, ZH_MAP } from "../i18n/zh-map.ts";

test("dictionary has ~50 curated entries", () => {
	const count = Object.keys(ZH_MAP).length;
	assert.ok(count >= 45 && count <= 60, `expected ~50 entries, got ${count}`);
});

test("whole-string exact match only — no substring or case folding", () => {
	assert.equal(translateUiText("Settings"), "设置");
	assert.equal(translateUiText("  Settings  "), "设置");
	assert.equal(translateUiText("Settings page"), null);
	assert.equal(translateUiText("settings"), null);
	assert.equal(translateUiText("Teach me about Settings"), null);
});

test("teaching content and user data are never in the dictionary", () => {
	for (const text of ["Question", "Answer", "Explain this", "What is photosynthesis?", "Hello world"]) {
		assert.equal(translateUiText(text), null, `must not translate: ${text}`);
	}
});

test("every entry is a non-empty string; brand names are allowed to stay identical", () => {
	const brands = new Set(["WorkBuddy CLI"]);
	for (const [english, chinese] of Object.entries(ZH_MAP)) {
		assert.ok(english.trim().length > 0);
		assert.ok(chinese.trim().length > 0);
		if (!brands.has(english)) assert.notEqual(english, chinese, `${english} should be translated`);
	}
});
