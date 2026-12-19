"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	WORKBUDDY_CLI_AUTH_STATES,
	WORKBUDDY_CLI_MINIMUM_VERSION,
	type UserSettings,
	type WorkBuddyCliStatus,
	type WorkBuddyCliAuthStatus,
} from "@/src/core";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

const POLL_INTERVAL_MS = 2_000;
const POLL_MAX_MS = 2 * 60 * 1_000;

export function workbuddyCliStatusLabel(status: WorkBuddyCliStatus | null): string {
	switch (status?.state) {
		case "not-found": return "Not found";
		case "meets-minimum": return `Version ${status.version} · meets minimum`;
		case "update-required": return `Version ${status.version} · update required`;
		default: return "Version could not be checked";
	}
}

/** Account names are user data: never routed through the translation map.
 *  The surrounding label IS translated by its whole-string dictionary entry. */
export function workbuddyCliAuthLabel(status: WorkBuddyCliAuthStatus | null): string {
	switch (status?.state) {
		case "not-configured": return "EXE path not configured";
		case "not-logged-in": return "Not logged in";
		case "unknown": return "Login status could not be read";
		case "logged-in": {
			const name = status.account?.nickname || status.account?.userId;
			if (!name) return "Logged in";
			const enterprise = status.account?.enterpriseName;
			return `Logged in: ${name}${enterprise ? ` (${enterprise})` : ""}`;
		}
		default: return "Login status unknown";
	}
}

/** Defence in depth: only four display strings, capped, come back to the UI. */
function sanitizeAuthStatus(value: WorkBuddyCliAuthStatus): WorkBuddyCliAuthStatus {
	if (!WORKBUDDY_CLI_AUTH_STATES.includes(value.state)) throw new Error("invalid auth status");
	const out: WorkBuddyCliAuthStatus = { state: value.state };
	if (value.account && typeof value.account === "object") {
		const clean: NonNullable<WorkBuddyCliAuthStatus["account"]> = {};
		for (const key of ["nickname", "userId", "enterpriseName", "authType"] as const) {
			const v = value.account[key];
			if (typeof v === "string" && v.length > 0 && v.length <= 200) clean[key] = v;
		}
		if (Object.keys(clean).length) out.account = clean;
	}
	return out;
}

export function WorkBuddyCliInstallationStatus() {
	const [enabled, setEnabled] = useState(false);
	const [exePath, setExePath] = useState("");
	const [exeDraft, setExeDraft] = useState("");
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [pathError, setPathError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<WorkBuddyCliStatus | null>(null);
	const [auth, setAuth] = useState<WorkBuddyCliAuthStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const [loggingIn, setLoggingIn] = useState(false);
	const [polling, setPolling] = useState(false);
	const request = useRef<AbortController | null>(null);
	const settingsRead = useRef<AbortController | null>(null);
	const settingsWrite = useRef<AbortController | null>(null);
	const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);
	const pollDeadline = useRef(0);

	const read = useCallback(async () => {
		settingsRead.current?.abort();
		const controller = new AbortController();
		settingsRead.current = controller;
		setLoaded(false);
		try {
			const response = await fetch("/api/settings", { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw new Error("settings unavailable");
			const body = await response.json() as { settings: UserSettings | null };
			if (!controller.signal.aborted) {
				const section = body.settings?.workbuddyCli;
				setEnabled(section?.enabled === true);
				const path = typeof section?.exePath === "string" ? section.exePath : "";
				setExePath(path);
				setExeDraft(path);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not load CodeBuddy CLI settings.");
		}
	}, []);
	useEffect(() => {
		void read();
		return () => { settingsRead.current?.abort(); settingsWrite.current?.abort(); request.current?.abort(); };
	}, [read]);
	useSettingsSaved((section) => { if (section === "workbuddyCli") void read(); });

	/** Replace-whole PUT: always send BOTH fields so a toggle never clears the path. */
	const saveEnabled = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/workbuddyCli", {
				method: "PUT", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: next, exePath: exePath || undefined }), signal: controller.signal,
			});
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.workbuddyCli?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.workbuddyCli.enabled);
				const stored = typeof body.settings.workbuddyCli.exePath === "string" ? body.settings.workbuddyCli.exePath : "";
				setExePath(stored);
				setExeDraft(stored);
				notifySettingsSaved("workbuddyCli");
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save CodeBuddy CLI settings.");
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	const savePath = async () => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setPathError(null);
		try {
			const response = await fetch("/api/settings/workbuddyCli", {
				method: "PUT", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled, exePath: exeDraft.trim() }), signal: controller.signal,
			});
			if (!response.ok) {
				const body = (await response.json().catch(() => ({}))) as { error?: string };
				throw new Error(typeof body.error === "string" ? body.error : "settings write failed");
			}
			const body = await response.json() as { settings: UserSettings };
			const stored = typeof body.settings?.workbuddyCli?.exePath === "string" ? body.settings.workbuddyCli.exePath : "";
			if (!controller.signal.aborted) {
				setExePath(stored);
				setExeDraft(stored);
				setPathError(null);
				notifySettingsSaved("workbuddyCli");
			}
		} catch (cause) {
			if (!controller.signal.aborted) setPathError(cause instanceof Error ? cause.message : "Could not save the EXE path.");
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	/** Version probe only on an explicit "Check again" click — never on launch. */
	const refresh = useCallback(async () => {
		if (!enabled || !exePath) return;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setBusy(true);
		try {
			const response = await fetch("/api/workbuddy-cli", { cache: "no-store", signal: controller.signal, headers: { "x-learnharness-workbuddy-cli": "1" } });
			if (!response.ok) throw new Error("status unavailable");
			const value = await response.json() as WorkBuddyCliStatus;
			if (!["not-found", "meets-minimum", "update-required", "version-unchecked"].includes(value.state)
				|| value.minimumVersion !== WORKBUDDY_CLI_MINIMUM_VERSION
				|| (value.version !== null && (typeof value.version !== "string" || !/^\d+\.\d+\.\d+$/.test(value.version)))) throw new Error("invalid status");
			if (!controller.signal.aborted) setStatus(value);
		} catch {
			if (!controller.signal.aborted) setStatus(null);
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}, [enabled, exePath]);

	/** Read-only file check (no CLI process). Safe to run on section open. */
	const refreshAuth = useCallback(async (): Promise<WorkBuddyCliAuthStatus | null> => {
		if (!enabled || !exePath) return null;
		const response = await fetch("/api/workbuddy-cli/auth-status", { cache: "no-store", headers: { "x-learnharness-workbuddy-cli": "1" } });
		if (!response.ok) throw new Error("auth status unavailable");
		return sanitizeAuthStatus(await response.json() as WorkBuddyCliAuthStatus);
	}, [enabled, exePath]);

	const stopPolling = useCallback(() => {
		if (pollTimer.current) { clearInterval(pollTimer.current); pollTimer.current = null; }
		setPolling(false);
	}, []);

	const startPolling = useCallback(() => {
		stopPolling();
		setPolling(true);
		pollDeadline.current = Date.now() + POLL_MAX_MS;
		void refreshAuth().then((value) => {
			if (value?.state === "logged-in") stopPolling();
		}).catch(() => {});
		pollTimer.current = setInterval(() => {
			if (Date.now() > pollDeadline.current) { stopPolling(); return; }
			void refreshAuth().then((value) => {
				if (value?.state === "logged-in") stopPolling();
			}).catch(() => {});
		}, POLL_INTERVAL_MS);
	}, [refreshAuth, stopPolling]);

	const login = async () => {
		if (loggingIn || !exePath) return;
		setLoggingIn(true);
		setError(null);
		try {
			const response = await fetch("/api/workbuddy-cli/login", {
				method: "POST", headers: { "x-learnharness-workbuddy-cli": "1" },
			});
			if (!response.ok) {
				const body = (await response.json().catch(() => ({}))) as { error?: string };
				throw new Error(typeof body.error === "string" ? body.error : "login could not start");
			}
			startPolling();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not start login.");
		} finally {
			setLoggingIn(false);
		}
	};

	useEffect(() => {
		if (enabled && exePath) {
			void refreshAuth().then((value) => setAuth(value)).catch(() => setAuth(null));
		} else {
			request.current?.abort();
			setAuth(null);
			stopPolling();
			setStatus(null);
			setBusy(false);
		}
		return () => { request.current?.abort(); stopPolling(); };
	}, [enabled, exePath, refreshAuth, stopPolling]);

	return <div className="space-y-2" data-testid="workbuddy-cli-installation">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">WorkBuddy CLI</span>
			<Toggle label="WorkBuddy CLI" checked={enabled} disabled={!loaded || saving} onChange={(next) => void saveEnabled(next)} />
		</div>
		{error && <p role="alert" className="text-xs text-error">{error}</p>}
		{enabled && <>
			<div className="flex items-center gap-2">
				<input
					type="text"
					value={exeDraft}
					onChange={(e) => setExeDraft(e.target.value)}
					onKeyDown={(e) => { if (e.key === "Enter") void savePath(); }}
					placeholder="C:\\path\\to\\codebuddy.exe"
					aria-label="CodeBuddy CLI EXE path"
					data-testid="workbuddy-cli-exe-path-input"
					disabled={saving}
					className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-background px-2 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50"
				/>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed"
					disabled={saving || exeDraft.trim() === exePath} onClick={() => void savePath()} data-testid="workbuddy-cli-save-path">Save path</Button>
			</div>
			{pathError && <p role="alert" className="text-xs text-error" data-testid="workbuddy-cli-path-error">{pathError}</p>}
			<p className="text-xs leading-relaxed text-muted-foreground" data-testid="workbuddy-cli-path-state">
				{exePath ? `EXE: ${exePath}` : "EXE path not configured"}
			</p>
			{!exePath && <p role="alert" className="text-xs leading-relaxed text-error">Set the EXE path above before signing in.</p>}
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground" data-testid="workbuddy-cli-version-state">{busy ? "Checking…" : workbuddyCliStatusLabel(status)}</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed"
					disabled={busy || !exePath} onClick={() => void refresh()} data-testid="workbuddy-cli-check-again">Check again</Button>
			</div>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground" data-testid="workbuddy-cli-auth-state">{workbuddyCliAuthLabel(auth)}</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed"
					disabled={!exePath || loggingIn || polling} onClick={() => void login()} data-testid="workbuddy-cli-login">
					{auth?.state === "logged-in" ? "Sign in again" : "Login WorkBuddy CLI"}
				</Button>
				{polling && <Button type="button" size="xs" variant="outline" className="cursor-pointer"
					onClick={stopPolling} data-testid="workbuddy-cli-cancel-polling">Cancel polling</Button>}
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed"
					disabled={!exePath} onClick={() => void refreshAuth().then((value) => setAuth(value)).catch(() => setAuth(null))}
					data-testid="workbuddy-cli-refresh-auth">Refresh login status</Button>
			</div>
			{status?.state === "not-found" && <p role="alert" data-testid="workbuddy-cli-path-hint" className="text-xs leading-relaxed text-error">The configured EXE could not be checked. Verify the path and try Check again.</p>}
			<p className="text-xs leading-relaxed text-muted-foreground">Download the native CodeBuddy CLI exe, unpack it, then set its absolute path above. LearnHarness never launches the CLI on app start.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Credentials stay in this app's userData, isolated from other installations. Checks here never start a CLI process. Requires v{WORKBUDDY_CLI_MINIMUM_VERSION}+.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Verify AI claims independently—they may be inaccurate, incomplete, misleading, or outdated.</p>
		</>}
	</div>;
}
