import { workbuddyCliLoginResponse } from "@/src/server";

/** User-triggered only: spawn the native exe's interactive login TUI. */
export async function POST(request: Request) {
	return workbuddyCliLoginResponse(request);
}
