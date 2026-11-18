import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { WORKBUDDY_CLI_NAMES, WORKBUDDY_DESKTOP_CLI_RELATIVE } from "./constants.ts";

/**
 * A discovered CLI entry. `script` is set when the entry is the desktop-app's
 * node script (P12: no native .exe); such entries must be launched through a
 * node runtime, never spawned directly and never through a shell.
 */
export type CliBinary = {
	/** Absolute command to spawn: either the executable itself or a node runtime. */
	command: string;
	/** Prefix args: empty for a native executable, [scriptPath] for a node script. */
	prefixArgs: string[];
	/** Stable identity for logging/diagnostics (never an auth/quota verdict). */
	label: string;
};

type BinaryLookup = {
	env: Record<string, string | undefined>;
	platform: NodeJS.Platform;
	homeDir: string;
	cwd?: string;
	isExecutable: (path: string) => boolean;
	isFile: (path: string) => boolean;
};

function getPathDirs(env: BinaryLookup["env"], paths: path.PlatformPath, homeDir: string): string[] {
	const fromPath = (env.PATH ?? "").split(paths.delimiter).filter(Boolean);
	if (paths === path.win32) {
		const appData = env.APPDATA ?? paths.join(homeDir, "AppData", "Roaming");
		return [...fromPath, paths.join(homeDir, ".local", "bin"), env.npm_config_prefix ?? paths.join(appData, "npm")];
	}
	const npmBin = env.npm_config_prefix ? paths.join(env.npm_config_prefix, "bin") : paths.join(homeDir, ".npm-global", "bin");
	return [...fromPath, paths.join(homeDir, ".local", "bin"), npmBin, "/opt/homebrew/bin", "/usr/local/bin"];
}

/** Directories where the desktop app may be installed, resolved from env/home. */
function desktopAppRoots(env: BinaryLookup["env"], paths: path.PlatformPath, homeDir: string): string[] {
	if (paths === path.win32) {
		const roots = [
			env.ProgramFiles,
			env["ProgramFiles(x86)"],
			env.LOCALAPPDATA && paths.join(env.LOCALAPPDATA, "Programs"),
			env.WORKBUDDY_HOME,
		].filter((value): value is string => typeof value === "string" && value.length > 0);
		return roots.flatMap((root) => [paths.join(root, "WorkBuddy"), root]);
	}
	return [env.WORKBUDDY_HOME, paths.join(homeDir, "Applications"), "/Applications", "/opt"].filter((value): value is string => !!value);
}

function resolveNodeRuntime(lookup: BinaryLookup, paths: path.PlatformPath): string | null {
	const configured = lookup.env.WORKBUDDY_NODE ?? lookup.env.NODE;
	if (configured && lookup.isExecutable(paths.resolve(lookup.cwd ?? process.cwd(), configured))) {
		return paths.resolve(lookup.cwd ?? process.cwd(), configured);
	}
	for (const name of paths === path.win32 ? ["node.exe", "node"] : ["node"]) {
		for (const dir of getPathDirs(lookup.env, paths, lookup.homeDir)) {
			const candidate = paths.resolve(lookup.cwd ?? process.cwd(), dir, name);
			if (lookup.isExecutable(candidate)) return candidate;
		}
	}
	return null;
}

/**
 * Discovery order (D4): PATH executables -> desktop bundled node script -> explicit config.
 * A PATH entry wins as a directly runnable command; the desktop script needs a node runtime.
 */
export function resolveWorkBuddyBinary(lookup: BinaryLookup): CliBinary | null {
	const paths = lookup.platform === "win32" ? path.win32 : path.posix;
	const cwd = lookup.cwd ?? process.cwd();
	const pathDirs = getPathDirs(lookup.env, paths, lookup.homeDir);

	// 1. PATH: directly runnable `codebuddy` / `cbc` (native binary or .exe).
	for (const name of WORKBUDDY_CLI_NAMES) {
		for (const dir of pathDirs) {
			const candidate = paths.resolve(cwd, dir, paths === path.win32 ? `${name}.exe` : name);
			if (lookup.isExecutable(candidate)) return { command: candidate, prefixArgs: [], label: name };
		}
	}

	// 2. Desktop-app bundled node script. No native exe; needs an explicit node runtime.
	for (const root of desktopAppRoots(lookup.env, paths, lookup.homeDir)) {
		const script = paths.resolve(cwd, root, WORKBUDDY_DESKTOP_CLI_RELATIVE);
		if (!lookup.isFile(script)) continue;
		const node = resolveNodeRuntime(lookup, paths);
		if (node) return { command: node, prefixArgs: [script], label: `${root}/${WORKBUDDY_DESKTOP_CLI_RELATIVE}` };
	}

	// 3. Explicit configuration: WORKBUDDY_CLI_PATH (node script needs a runtime too).
	const explicit = lookup.env.WORKBUDDY_CLI_PATH;
	if (explicit) {
		const target = paths.resolve(cwd, explicit);
		if (lookup.isFile(target)) {
			if (lookup.isExecutable(target)) return { command: target, prefixArgs: [], label: explicit };
			const node = resolveNodeRuntime(lookup, paths);
			if (node) return { command: node, prefixArgs: [target], label: explicit };
		}
	}

	return null;
}

function isExecutableFile(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function isFile(filePath: string): boolean {
	try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

export function getWorkBuddyBinary(): CliBinary | null {
	return resolveWorkBuddyBinary({
		env: process.env,
		platform: process.platform,
		homeDir: os.homedir(),
		isExecutable: isExecutableFile,
		isFile,
	});
}
