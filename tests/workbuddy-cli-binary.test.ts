/**
 * WorkBuddy CLI discovery (src/agent/workbuddy-cli/binary.ts).
 * P12: the desktop entry is a node script, not a native .exe, so discovery
 * returns a command + prefix args (node runtime + script).
 */
import assert from "node:assert/strict";
import test from "node:test";

import { resolveWorkBuddyBinary } from "../src/agent/workbuddy-cli/binary.ts";

const HOME = "/home/u";

function resolveWith(opts: {
	executables?: string[];
	files?: string[];
	env?: Record<string, string>;
	platform?: NodeJS.Platform;
	homeDir?: string;
	cwd?: string;
	listDirs?: (dir: string) => string[];
}) {
	const exec = new Set(opts.executables ?? []);
	const files = new Set(opts.files ?? []);
	return resolveWorkBuddyBinary({
		env: opts.env ?? {},
		platform: opts.platform ?? "linux",
		homeDir: opts.homeDir ?? HOME,
		cwd: opts.cwd,
		isExecutable: (p) => exec.has(p),
		isFile: (p) => files.has(p) || exec.has(p),
		...(opts.listDirs ? { listDirs: opts.listDirs } : {}),
	});
}

test("prefers a PATH executable over the desktop script", () => {
	const binary = resolveWith({
		executables: ["/usr/bin/codebuddy", "/usr/bin/node"],
		env: { PATH: "/usr/bin" },
	});
	assert.equal(binary?.command, "/usr/bin/codebuddy");
	assert.deepEqual(binary?.prefixArgs, []);
});

test("cbc alias is discoverable on PATH", () => {
	const binary = resolveWith({ executables: ["/opt/bin/cbc"], env: { PATH: "/opt/bin" } });
	assert.equal(binary?.command, "/opt/bin/cbc");
});

test("windows finds codebuddy.exe and never a .cmd-only install", () => {
	const winHome = "C:\\Users\\u";
	const env = { PATH: "C:\\bin", APPDATA: `${winHome}\\AppData\\Roaming` };
	assert.equal(resolveWith({ executables: ["C:\\bin\\codebuddy.cmd"], env, platform: "win32", homeDir: winHome }), null);
	const binary = resolveWith({ executables: ["C:\\bin\\codebuddy.exe"], env, platform: "win32", homeDir: winHome });
	assert.equal(binary?.command, "C:\\bin\\codebuddy.exe");
});

test("desktop node script is launched via a resolved node runtime", () => {
	const script = `${HOME}/resources/app.asar.unpacked/cli/bin/codebuddy`;
	const binary = resolveWith({
		files: [script],
		executables: ["/usr/bin/node"],
		env: { PATH: "/usr/bin", WORKBUDDY_HOME: HOME },
	});
	assert.equal(binary?.command, "/usr/bin/node");
	assert.deepEqual(binary?.prefixArgs, [script]);
	assert.match(binary?.label ?? "", /codebuddy$/);
});

test("desktop script without a node runtime is not advertised", () => {
	const script = `${HOME}/resources/app.asar.unpacked/cli/bin/codebuddy`;
	assert.equal(resolveWith({
		files: [script],
		env: { PATH: "/empty", WORKBUDDY_HOME: HOME },
	}), null);
});

test("explicit WORKBUDDY_CLI_PATH config works for a node script", () => {
	const script = "/opt/custom/codebuddy";
	const binary = resolveWith({
		files: [script],
		executables: ["/usr/bin/node"],
		env: { PATH: "/usr/bin", WORKBUDDY_CLI_PATH: script },
	});
	assert.equal(binary?.command, "/usr/bin/node");
	assert.deepEqual(binary?.prefixArgs, [script]);
});

test("returns null when nothing is found", () => {
	assert.equal(resolveWith({ env: { PATH: "/usr/bin" } }), null);
});

test("windows explicit node script goes through the node runtime, never spawned directly", () => {
	// fs.accessSync(X_OK) reports true for ANY file on Windows — the full CLI's
	// extensionless bin entry must still be launched via node (spawn ENOENT otherwise).
	const script = "C:\\node\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy";
	const node = "C:\\node\\node.exe";
	const binary = resolveWith({
		files: [script],
		executables: [script, node], // Windows: isExecutable() true for both
		env: { PATH: "C:\\node", WORKBUDDY_CLI_PATH: script, WORKBUDDY_NODE: node },
		platform: "win32",
		homeDir: "C:\\Users\\u",
	});
	assert.equal(binary?.command, node);
	assert.deepEqual(binary?.prefixArgs, [script]);
});

test("windows explicit .exe stays directly spawnable", () => {
	const exe = "C:\\bin\\codebuddy.exe";
	const binary = resolveWith({
		executables: [exe],
		env: { PATH: "C:\\bin", WORKBUDDY_CLI_PATH: exe },
		platform: "win32",
		homeDir: "C:\\Users\\u",
	});
	assert.equal(binary?.command, exe);
	assert.deepEqual(binary?.prefixArgs, []);
});

const TOOLCHAIN_HOME = "C:\\Users\\u";
const VERSIONS_ROOT = `${TOOLCHAIN_HOME}\\.workbuddy\\binaries\\node\\versions`;
const toolchainScript = (v: string) => `${VERSIONS_ROOT}\\${v}\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy`;
const toolchainNode = (v: string) => `${VERSIONS_ROOT}\\${v}\\node.exe`;

test("discovers the WorkBuddy-managed full CLI without any PATH or env config", () => {
	// Packaged app launched by double-click: no launcher bat, no WORKBUDDY_* env.
	const v = "22.22.2-6";
	const binary = resolveWith({
		files: [toolchainScript(v)],
		executables: [toolchainNode(v)],
		platform: "win32",
		homeDir: TOOLCHAIN_HOME,
		listDirs: (dir) => dir === VERSIONS_ROOT ? [v] : [],
	});
	assert.equal(binary?.command, toolchainNode(v));
	assert.deepEqual(binary?.prefixArgs, [toolchainScript(v)]);
	assert.match(binary?.label ?? "", /workbuddy-toolchain\//);
});

test("toolchain discovery picks the newest installed version", () => {
	const older = "20.0.0", newer = "22.22.2-6";
	const binary = resolveWith({
		files: [toolchainScript(older), toolchainScript(newer)],
		executables: [toolchainNode(older), toolchainNode(newer)],
		platform: "win32",
		homeDir: TOOLCHAIN_HOME,
		listDirs: (dir) => dir === VERSIONS_ROOT ? [older, newer] : [],
	});
	assert.equal(binary?.command, toolchainNode(newer));
	assert.deepEqual(binary?.prefixArgs, [toolchainScript(newer)]);
});

test("PATH node-script CLI wins over the WorkBuddy toolchain (isolated node install)", () => {
	// A copied standalone node at the front of PATH must beat the legacy
	// ~/.workbuddy toolchain: same-directory node.exe + CLI script, no .exe shim.
	const dir = "D:\\AIwork\\adev-tools\\node";
	const script = `${dir}\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy`;
	const node = `${dir}\\node.exe`;
	const legacy = "C:\\Users\\u\\.workbuddy\\binaries\\node\\versions\\22.22.2-6";
	const legacyScript = `${legacy}\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy`;
	const legacyNode = `${legacy}\\node.exe`;
	const binary = resolveWith({
		files: [script, legacyScript],
		executables: [node, legacyNode, script, legacyScript], // Windows X_OK lies
		env: { PATH: `${dir};${legacy}` },
		platform: "win32",
		homeDir: TOOLCHAIN_HOME,
		listDirs: (d) => d === VERSIONS_ROOT ? ["22.22.2-6"] : [],
	});
	assert.equal(binary?.command, node);
	assert.deepEqual(binary?.prefixArgs, [script]);
	assert.match(binary?.label ?? "", /adev-tools/);
});

test("PATH node-script CLI is ignored without a sibling node runtime", () => {
	const dir = "D:\\AIwork\\adev-tools\\node";
	const script = `${dir}\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy`;
	assert.equal(resolveWith({
		files: [script],
		executables: [script], // script "executable" on Windows, but no node.exe
		env: { PATH: dir },
		platform: "win32",
		homeDir: TOOLCHAIN_HOME,
	}), null);
});

test("toolchain discovery still requires a node runtime (no direct spawn of the script)", () => {
	const v = "22.22.2-6";
	const binary = resolveWith({
		files: [toolchainScript(v)],
		executables: [toolchainScript(v)], // Windows X_OK lies; no node.exe present
		platform: "win32",
		homeDir: TOOLCHAIN_HOME,
		listDirs: () => [v],
	});
	assert.equal(binary, null);
});
