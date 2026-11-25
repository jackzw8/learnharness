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
	/** Optional: directory lister for D4 level 4 (WorkBuddy-managed toolchain). Tests inject it. */
	listDirs?: (dir: string) => string[];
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
 * Can this entry be spawned DIRECTLY (no shell, no node runtime)?
 *
 * On POSIX the executable bit is authoritative. On Windows fs.accessSync(X_OK)
 * reports success for ANY existing file — including the full CLI's extensionless
 * node script — so a suffix gate is required: only .exe/.com are real native
 * commands. Everything else (notably a node script) must go through an explicit
 * node runtime, or spawn() dies with ENOENT (2026-11-25 measured on the full
 * @tencent-ai/codebuddy-code bin entry). .cmd is deliberately NOT accepted:
 * it needs cmd.exe, and this adapter never spawns through a shell (P12).
 */
function isDirectlySpawnable(lookup: BinaryLookup, paths: path.PlatformPath, target: string): boolean {
	if (!lookup.isExecutable(target)) return false;
	if (paths !== path.win32) return true;
	return /\.(exe|com)$/i.test(target);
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

	// 1b. PATH node-script CLI (fork-local 2026-11-25). A standalone node install
	//     (e.g. D:\AIwork\adev-tools\node, deliberately copied off WorkBuddy's
	//     tree) has no codebuddy.exe — only a node.exe plus the full CLI's node
	//     script under node_modules. Highest priority: an explicit PATH entry
	//     is the user's chosen runtime. Never spawn the script directly (Windows
	//     X_OK lies); always use the node.exe in the SAME directory so the CLI
	//     and its runtime cannot drift apart.
	for (const dir of pathDirs) {
		const script = paths.resolve(cwd, dir, "node_modules", "@tencent-ai", "codebuddy-code", "bin", "codebuddy");
		if (!lookup.isFile(script)) continue;
		const runtime = paths.resolve(cwd, dir, paths === path.win32 ? "node.exe" : "bin/node");
		if (lookup.isExecutable(runtime)) return { command: runtime, prefixArgs: [script], label: `${dir}/node_modules/@tencent-ai/codebuddy-code` };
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
			if (isDirectlySpawnable(lookup, paths, target)) return { command: target, prefixArgs: [], label: explicit };
			// Windows node script (X_OK lies): fall through to the node runtime.
			const node = resolveNodeRuntime(lookup, paths);
			if (node) return { command: node, prefixArgs: [target], label: explicit };
		}
	}

	// 4. WorkBuddy-managed node toolchain (fork-local 2026-11-25). The full CLI
	//    is installed under ~/.workbuddy/binaries/node/versions/<v>/node_modules/
	//    @tencent-ai/codebuddy-code/bin/codebuddy, with a node.exe beside it —
	//    NOT on the system PATH and not a desktop-app install. Scan it so a
	//    packaged app launched by double-click (no launcher script) still finds
	//    the CLI. No auth/quota probe: only file existence + node runtime.
	if (lookup.listDirs) {
		const versionsRoot = paths.resolve(cwd, lookup.homeDir, ".workbuddy", "binaries", "node", "versions");
		let versions: string[] = [];
		try { versions = lookup.listDirs(versionsRoot); } catch { /* no toolchain installed */ }
		// Newest first — a WorkBuddy update leaves older version trees behind.
		for (const version of versions.sort().reverse()) {
			const base = paths.resolve(versionsRoot, version);
			const script = paths.resolve(base, "node_modules", "@tencent-ai", "codebuddy-code", "bin", "codebuddy");
			if (!lookup.isFile(script)) continue;
			const runtime = paths.resolve(base, paths === path.win32 ? "node.exe" : "bin/node");
			const node = lookup.isExecutable(runtime) ? runtime : resolveNodeRuntime(lookup, paths);
			if (node) return { command: node, prefixArgs: [script], label: `workbuddy-toolchain/${version}` };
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
		listDirs: (dir) => fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name),
	});
}
