import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";

const DEFAULT_CONSOLE_URL = "https://console.telos.dev";
const CLI_CLIENT_ID = "telos-cli";

export type StoredCliAuth = {
	readonly consoleUrl: string;
	readonly token: string;
	readonly user: {
		readonly id: string;
		readonly email: string;
		readonly name: string;
	};
	readonly workspaceSlug?: string;
	readonly signedInAt: string;
};

export function authFilePath(): string {
	return process.env.TELOS_AUTH_FILE ?? join(homedir(), ".telos", "auth.json");
}

export function readStoredAuth(): StoredCliAuth | undefined {
	const path = authFilePath();
	if (!existsSync(path)) return undefined;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as StoredCliAuth;
	} catch {
		return undefined;
	}
}

export function writeStoredAuth(auth: StoredCliAuth): void {
	const path = authFilePath();
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
	try {
		chmodSync(path, 0o600);
	} catch {
		// Best-effort permission lock on platforms that support chmod.
	}
}

export function clearStoredAuth(): void {
	const path = authFilePath();
	if (existsSync(path)) rmSync(path, { force: true });
}

export function openBrowser(url: string): void {
	const command =
		process.platform === "darwin"
			? "open"
			: process.platform === "win32"
				? "start"
				: "xdg-open";
	try {
		spawn(command, [url], { stdio: "ignore", detached: true }).unref();
	} catch {
		// Printed below; the user can open it by hand.
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

type DeviceCodeResponse = {
	readonly device_code: string;
	readonly user_code: string;
	readonly verification_uri: string;
	readonly verification_uri_complete?: string;
	readonly expires_in: number;
	readonly interval?: number;
};

type DeviceTokenResponse = {
	readonly access_token?: string;
	readonly error?: string;
	readonly error_description?: string;
};

/**
 * Sign in to the hosted Telos Console via Better Auth's OAuth 2.0 Device
 * Authorization flow and save the CLI session token in `~/.telos/auth.json`.
 */
export async function login(options: {
	readonly consoleUrl?: string;
	readonly browser?: boolean;
	readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<StoredCliAuth> {
	const base = (
		options.consoleUrl ??
		process.env.TELOS_CONSOLE_URL ??
		DEFAULT_CONSOLE_URL
	).replace(/\/$/u, "");
	const transport = options.fetch ?? globalThis.fetch;

	const codeRes = await transport(`${base}/api/auth/device/code`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ client_id: CLI_CLIENT_ID }),
	});
	if (!codeRes.ok) {
		throw new Error(
			`Could not start login at ${base} (${codeRes.status}): ${(await codeRes.text()).slice(0, 200)}`,
		);
	}
	const device = (await codeRes.json()) as DeviceCodeResponse;
	const verifyUrl = device.verification_uri_complete
		? device.verification_uri_complete.startsWith("http")
			? device.verification_uri_complete
			: `${base}${device.verification_uri_complete}`
		: device.verification_uri.startsWith("http")
			? `${device.verification_uri}?user_code=${encodeURIComponent(device.user_code)}`
			: `${base}${device.verification_uri}?user_code=${encodeURIComponent(device.user_code)}`;

	console.log(`Verification code: ${device.user_code}`);
	console.log(`Open in browser:   ${verifyUrl}`);
	if (options.browser !== false) openBrowser(verifyUrl);

	const deadline = Date.now() + (device.expires_in ?? 600) * 1000;
	let intervalMs = (device.interval ?? 5) * 1000;

	let accessToken: string | undefined;
	while (Date.now() < deadline) {
		await sleep(intervalMs);
		const pollRes = await transport(`${base}/api/auth/device/token`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
				device_code: device.device_code,
				client_id: CLI_CLIENT_ID,
			}),
		});
		const data = (await pollRes
			.json()
			.catch(() => ({}))) as DeviceTokenResponse;
		if (data.access_token) {
			accessToken = data.access_token;
			break;
		}
		if (data.error === "authorization_pending") continue;
		if (data.error === "slow_down") {
			intervalMs += 5_000;
			continue;
		}
		if (data.error === "access_denied")
			throw new Error("Login was denied in the browser.");
		if (data.error === "expired_token")
			throw new Error("Login code expired. Run `telos login` again.");
		if (!pollRes.ok) {
			throw new Error(
				data.error_description ??
					data.error ??
					`Login failed (${pollRes.status})`,
			);
		}
	}

	if (!accessToken)
		throw new Error("Login timed out before authorization completed.");

	const meRes = await transport(`${base}/api/me`, {
		headers: { authorization: `Bearer ${accessToken}` },
	});
	if (!meRes.ok)
		throw new Error(`Signed in, but could not load profile (${meRes.status}).`);
	const me = (await meRes.json()) as {
		readonly user: {
			readonly id: string;
			readonly email: string;
			readonly name: string;
		};
		readonly activeWorkspace?: { readonly slug: string } | null;
	};

	const stored: StoredCliAuth = {
		consoleUrl: base,
		token: accessToken,
		user: me.user,
		...(me.activeWorkspace?.slug
			? { workspaceSlug: me.activeWorkspace.slug }
			: {}),
		signedInAt: new Date().toISOString(),
	};
	writeStoredAuth(stored);
	console.log(
		`Signed in as ${stored.user.name} <${stored.user.email}>${stored.workspaceSlug ? ` (workspace: ${stored.workspaceSlug})` : ""}`,
	);
	return stored;
}

export const loginCommand: Command = {
	name: "login",
	summary: "Sign in to Telos Console in your browser",
	async run({ args }) {
		const { flags, positionals } = parseArgs(args);
		if (positionals.length)
			throw new Error(
				"Usage: telos login [--url <console-url>] [--no-browser]",
			);
		await login({
			...(flags.url ? { consoleUrl: flags.url } : {}),
			browser: flags["no-browser"] !== "true",
		});
	},
};

export const logoutCommand: Command = {
	name: "logout",
	summary: "Sign out of Telos Console on this machine",
	async run() {
		const existing = readStoredAuth();
		if (existing) {
			await fetch(`${existing.consoleUrl}/api/auth/sign-out`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${existing.token}`,
				},
				body: "{}",
			}).catch(() => undefined);
			clearStoredAuth();
			console.log(`Signed out (${existing.user.email}).`);
		} else {
			console.log("Not signed in.");
		}
	},
};

export const whoamiCommand: Command = {
	name: "whoami",
	summary: "Show the signed-in Telos Console account and active workspace",
	async run() {
		const existing = readStoredAuth();
		if (!existing) {
			console.log("Not signed in. Run `telos login`.");
			return;
		}
		console.log(`${existing.user.name} <${existing.user.email}>`);
		console.log(`console:   ${existing.consoleUrl}`);
		if (existing.workspaceSlug)
			console.log(`workspace: ${existing.workspaceSlug}`);
	},
};
