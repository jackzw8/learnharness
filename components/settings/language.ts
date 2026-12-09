"use client";

/**
 * Locale preference for the self-use Chinese UI patch (2026-12-09).
 * Deliberately NOT in settings.json: that file's contract is parsed and
 * validated by the server, and adding a field there would touch every
 * upstream merge. A device-local flag + CustomEvent keeps the footprint to
 * new files plus one row in the Appearance section.
 */
export type UiLanguage = "en" | "zh";
export const UI_LANGUAGE_KEY = "lh:ui-language";
export const UI_LANGUAGE_EVENT = "lh:ui-language-changed";

export function readUiLanguage(): UiLanguage {
	if (typeof localStorage === "undefined") return "en";
	try { return localStorage.getItem(UI_LANGUAGE_KEY) === "zh" ? "zh" : "en"; }
	catch { return "en"; }
}

export function writeUiLanguage(language: UiLanguage): void {
	try { localStorage.setItem(UI_LANGUAGE_KEY, language); } catch { /* private mode */ }
	window.dispatchEvent(new CustomEvent(UI_LANGUAGE_EVENT, { detail: { language } }));
}
