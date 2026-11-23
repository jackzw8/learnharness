import { inspectWorkBuddyInstallation } from "../agent/workbuddy-cli/installation.ts";
import { initAuthEnv } from "./keys.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";
import { workbuddyCliEnabled } from "./workbuddy-cli-config.ts";

/** The Settings status seam: initialize provenance before any child env is copied. */
export async function workbuddyCliInstallationStatus() {
	initAuthEnv();
	return inspectWorkBuddyInstallation();
}

/** Same-origin browser intent, not user authentication. No CORS grants.
 * Install/version only: never an auth, model-access, quota or billing verdict. */
export async function workbuddyCliInstallationResponse(
	request: Request,
	inspect = workbuddyCliInstallationStatus,
	enabled = workbuddyCliEnabled,
): Promise<Response> {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	if (request.method !== "GET" || !origin
		|| request.headers.get("x-learnharness-workbuddy-cli") !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site"
		|| (supplied !== null && supplied !== origin)) {
		return Response.json({ error: "WorkBuddy CLI checks require a same-origin LearnHarness request." }, { status: 403, headers });
	}
	if (!enabled()) return Response.json({ error: "WorkBuddy CLI is disabled." }, { status: 403, headers });
	return Response.json(await inspect(), { headers });
}
