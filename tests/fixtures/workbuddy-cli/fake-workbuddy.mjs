/**
 * Minimal stand-in for the WorkBuddy CLI (S2 has no MCP bridge).
 * Drains stdin, then replays the ndjson scenario named by FAKE_CLI_SCENARIO.
 * Lines beginning with "{" are written verbatim to stdout.
 * Directives: {"fake":"exit","code":N,"stderr":"..."} or {"fake":"hold"}.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

async function drainStdin() {
	await new Promise((resolve) => {
		const rl = createInterface({ input: process.stdin });
		rl.on("data", () => {});
		rl.on("close", resolve);
	});
}

const scenarioPath = process.env.FAKE_CLI_SCENARIO;
if (!scenarioPath) {
	console.error("FAKE_CLI_SCENARIO is required");
	process.exit(2);
}

await drainStdin();
const lines = readFileSync(scenarioPath, "utf8").split("\n").filter(Boolean);

for (const line of lines) {
	let directive;
	try { directive = JSON.parse(line); } catch { /* not JSON: emit raw */ }
	if (directive && typeof directive.fake === "string") {
		if (directive.fake === "stderr") { process.stderr.write(`${directive.text ?? ""}\n`); continue; }
		if (directive.fake === "exit") {
			if (directive.stderr) process.stderr.write(`${directive.stderr}\n`);
			process.exit(directive.code ?? 0);
		}
		if (directive.fake === "hold") {
			setInterval(() => {}, 60_000);
			await new Promise(() => {});
		}
		continue;
	}
	process.stdout.write(`${line}\n`);
}
