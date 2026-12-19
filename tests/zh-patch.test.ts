/**
 * Self-use Chinese UI patch: dictionary scope and locale storage.
 * The patch translates framework labels only — teaching content can never
 * be in the map, and whole-string matching keeps that boundary hard.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { translateUiText, ZH_MAP } from "../i18n/zh-map.ts";
import { readUiLanguage, UI_LANGUAGE_KEY } from "../components/settings/language.ts";

test("dictionary covers the Settings surface", () => {
	const count = Object.keys(ZH_MAP).length;
	assert.ok(count >= 150, `expected broad Settings coverage, got ${count}`);
});

test("the language row's label is translated", () => {
	assert.equal(translateUiText("the Chinese language"), "中文语言");
});

test("whole-string exact match only — no substring or case folding", () => {
	assert.equal(translateUiText("Settings"), "设置");
	assert.equal(translateUiText("  Settings  "), "设置");
	assert.equal(translateUiText("Settings page"), null);
	assert.equal(translateUiText("settings"), null);
	assert.equal(translateUiText("Teach me about Settings"), null);
});

test("templated override hints translate via the curated inner label", () => {
	assert.equal(translateUiText("Use your override for Accuracy"), "使用你对「准确性」的覆盖设置");
	assert.equal(translateUiText("Use your override for Side conversations"), "使用你对「旁支对话」的覆盖设置");
	assert.equal(translateUiText("Use your override for Something untranslated"), null);
});

test("teaching content and user data are never in the dictionary", () => {
	// UI labels such as "Question" / "Explain" ARE translated (teaching-flow
	// chrome), but the actual model-generated or user-authored content must
	// stay in its original language. Whole-string matching enforces this.
	for (const text of ["Explain this", "What is photosynthesis?", "Hello world", "The capital of France is"]) {
		assert.equal(translateUiText(text), null, `must not translate: ${text}`);
	}
});

test("teaching & practice flow labels are translated", () => {
	for (const [label, zh] of [
		["Question", "问题"],
		["Explain", "讲解"],
		["Your answer", "你的答案"],
		["What do you want to practice?", "你想练习什么？"],
		["Model solution", "参考答案"],
		["Check your understanding", "检查你的理解"],
	] as const) {
		assert.equal(translateUiText(label), zh);
	}
});

test("Chinese is the default; only an explicit saved en opts out", () => {
	// Mock a minimal localStorage on the global scope for this pure-logic check.
	const store = new Map<string, string>();
	(globalThis as unknown as { localStorage: Storage }).localStorage = {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, v),
		removeItem: (k: string) => void store.delete(k),
		clear: () => store.clear(),
		key: (i: number) => [...store.keys()][i] ?? null,
		get length() { return store.size; },
	} as Storage;
	assert.equal(readUiLanguage(), "zh", "first launch with no saved value is Chinese");
	store.set(UI_LANGUAGE_KEY, "zh");
	assert.equal(readUiLanguage(), "zh");
	store.set(UI_LANGUAGE_KEY, "en");
	assert.equal(readUiLanguage(), "en", "explicit en is respected");
	store.set(UI_LANGUAGE_KEY, "garbage");
	assert.equal(readUiLanguage(), "zh", "unknown value falls back to Chinese");
});

test("every entry is a non-empty string; brand names are allowed to stay identical", () => {
	const brands = new Set(["WorkBuddy CLI", "ChatGPT", "Claude Code"]);
	for (const [english, chinese] of Object.entries(ZH_MAP)) {
		assert.ok(english.trim().length > 0);
		assert.ok(chinese.trim().length > 0);
		if (!brands.has(english)) assert.notEqual(english, chinese, `${english} should be translated`);
	}
});
