import { workbuddyCliAuthStatusResponse } from "@/src/server";

/** Read-only credential-file check. No CLI process is started here. */
export async function GET(request: Request) {
	return workbuddyCliAuthStatusResponse(request);
}
