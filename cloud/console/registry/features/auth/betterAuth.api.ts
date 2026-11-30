import { api } from "telos/api";
import { authPort } from "~registry/ports/auth/auth.port.ts";

/** Better Auth GET handler: OAuth callbacks, session inspection, JWKS, device status. */
export const authGet = api(
	{ mode: "raw", expose: true, method: "GET", path: "/auth/*" },
	async (request) => authPort.handle(request),
);

/** Better Auth POST handler: email/password sign-in/up, sign-out, OAuth start, device flow, org actions. */
export const authPost = api(
	{ mode: "raw", expose: true, method: "POST", path: "/auth/*" },
	async (request) => authPort.handle(request),
);
