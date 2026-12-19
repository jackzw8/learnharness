"use client";

/**
 * Self-use Chinese UI patch (2026-12-09; default-on since 2026-12-19).
 * Mounted once in app/layout.tsx. Chinese is the default locale — only an
 * explicit saved "en" opts out.
 *
 * Scope: framework chrome plus teaching/practice flow UI labels. The map
 * contains curated UI labels, and matching is whole-string exact, so model
 * output, question/problem BODY text and user data can never be translated.
 * Known content roots are additionally skipped as a belt-and-braces guard.
 *
 * Upstream-safe: this file, i18n/zh-map.ts and settings/language.ts are new;
 * the only existing-file change is one line in app/layout.tsx.
 */
import { useEffect } from "react";
import { translateUiText } from "@/i18n/zh-map";
import { readUiLanguage, UI_LANGUAGE_EVENT, type UiLanguage } from "@/components/settings/language";

/** Content surfaces that must stay in their original language. */
/** For TEXT NODES only: never translate user/authored content. */
const SKIP_SELECTOR = [
	"[data-lh-zh-skip]",
	"[contenteditable='true']",
	"textarea",
	"script", "style", "code", "pre",
	"[data-testid='chat-message']",
	"[data-testid='question-content']",
	"[data-testid='problem-content']",
].join(",");

/** For ATTRIBUTES: only skip explicit opt-outs and code/data roots; an
 * input's aria-label/title/placeholder is UI chrome, not its content. */
const SKIP_ATTR_SELECTOR = [
	"[data-lh-zh-skip]",
	"script", "style", "code", "pre",
].join(",");

const ATTRS = ["title", "aria-label", "placeholder"] as const;

type Original = { text: string; attrs: Partial<Record<(typeof ATTRS)[number], string>> };
const originals = new WeakMap<Node, Original>();

function translatedNode(node: Node, language: UiLanguage): void {
	if (node.nodeType !== Node.TEXT_NODE) return;
	const text = (node.textContent ?? "").trim();
	if (!text) return;
	const parent = node.parentElement;
	if (!parent || parent.closest(SKIP_SELECTOR)) return;
	const stored = originals.get(node);
	const source = stored?.text ?? text;
	if (language === "en") {
		if (stored) {
			node.textContent = source;
			originals.delete(node);
		}
		return;
	}
	const zh = translateUiText(source);
	if (zh === null) return;
	if (!stored) originals.set(node, { text: source, attrs: {} });
	if (node.textContent !== zh) node.textContent = zh;
}

function translatedAttrs(element: Element, language: UiLanguage): void {
	if (!(element instanceof HTMLElement) || element.closest(SKIP_ATTR_SELECTOR)) return;
	const stored = originals.get(element);
	const original: Original = { text: "", attrs: { ...(stored?.attrs ?? {}) } };
	let touched = false;
	for (const attr of ATTRS) {
		const current = element.getAttribute(attr);
		if (current === null) continue;
		const source = original.attrs[attr] ?? current;
		original.attrs[attr] = source;
		if (language === "en") {
			if (current !== source) element.setAttribute(attr, source);
		} else {
			const zh = translateUiText(source);
			if (zh !== null && current !== zh) { element.setAttribute(attr, zh); touched = true; }
		}
	}
	if (language === "en" && stored) {
		originals.delete(element);
	} else if (touched || stored) {
		originals.set(element, original);
	}
}

function apply(root: ParentNode, language: UiLanguage): void {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	let node: Node | null;
	while ((node = walker.nextNode())) translatedNode(node, language);
	for (const element of root.querySelectorAll("*")) translatedAttrs(element, language);
}

export function ZhPatch(): null {
	useEffect(() => {
		let language = readUiLanguage();
		const run = (next: UiLanguage = language) => { language = next; apply(document.body, language); };
		run();
		const observer = new MutationObserver((records) => {
			for (const record of records) {
				// React often fills an existing text node (characterData) instead of
				// adding a new one — handle that target or late labels stay English.
				if (record.type === "characterData" && record.target.nodeType === Node.TEXT_NODE) {
					translatedNode(record.target, language);
				}
				// React re-applies English aria-label/title/placeholder after hydration;
				// watching attributes keeps those labels Chinese.
				if (record.type === "attributes" && record.target instanceof Element) {
					translatedAttrs(record.target, language);
				}
				for (const added of record.addedNodes) {
					if (added.nodeType === Node.TEXT_NODE) translatedNode(added, language);
					else if (added instanceof Element) {
						// translate the added element's OWN attrs (apply() only
						// walks descendants, so a freshly added button with an
						// aria-label would otherwise stay English).
						translatedNode(added, language);
						translatedAttrs(added, language);
						apply(added, language);
					}
				}
			}
		});
		observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: [...ATTRS] });
		const onLanguage = (event: Event) => {
			const next = (event as CustomEvent<{ language?: UiLanguage }>).detail?.language;
			if (next === "zh" || next === "en") run(next);
		};
		window.addEventListener(UI_LANGUAGE_EVENT, onLanguage);
		return () => { observer.disconnect(); window.removeEventListener(UI_LANGUAGE_EVENT, onLanguage); };
	}, []);
	return null;
}
