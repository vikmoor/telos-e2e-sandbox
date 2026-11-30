import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { fromIni } from "@aws-sdk/credential-providers";
import { isAwsError } from "./clients.ts";

const require = createRequire(import.meta.url);

export type AwsProfile = {
	readonly name: string;
	readonly region?: string;
	/** True for IAM Identity Center profiles, which need `aws sso login`. */
	readonly sso: boolean;
	/** Where it was declared. */
	readonly source: "config" | "credentials";
};

/** Parse the `[profile x]` and `[x]` sections of the AWS CLI's ini files. */
export function parseProfiles(
	config: string,
	credentials: string,
): readonly AwsProfile[] {
	const profiles = new Map<string, AwsProfile>();
	const read = (text: string, source: AwsProfile["source"]) => {
		let current: { name: string; region?: string; sso: boolean } | undefined;
		for (const raw of text.split("\n")) {
			const line = raw.trim();
			if (!line || line.startsWith("#") || line.startsWith(";")) continue;
			const section = /^\[\s*([^\]]+?)\s*\]$/u.exec(line);
			if (section) {
				if (current)
					profiles.set(current.name, {
						...current,
						source: profiles.get(current.name)?.source ?? source,
					});
				const header = section[1] ?? "";
				// `[sso-session x]` and `[services x]` are not profiles.
				const named = /^profile\s+(.+)$/u.exec(header);
				current = /^(sso-session|services)\s/u.test(header)
					? undefined
					: { name: named?.[1] ?? header, sso: false };
				continue;
			}
			if (!current) continue;
			const [key, ...rest] = line.split("=");
			const value = rest.join("=").trim();
			const name = key?.trim() ?? "";
			if (name === "region") current.region = value;
			if (
				name === "sso_session" ||
				name === "sso_start_url" ||
				name === "sso_account_id"
			)
				current.sso = true;
		}
		if (current)
			profiles.set(current.name, {
				...current,
				source: profiles.get(current.name)?.source ?? source,
			});
	};
	read(credentials, "credentials");
	read(config, "config");
	return [...profiles.values()].sort((left, right) =>
		left.name.localeCompare(right.name),
	);
}

export function listProfiles(home: string = homedir()): readonly AwsProfile[] {
	const readIfPresent = (path: string) =>
		existsSync(path) ? readFileSync(path, "utf8") : "";
	return parseProfiles(
		readIfPresent(join(home, ".aws", "config")),
		readIfPresent(join(home, ".aws", "credentials")),
	);
}

export type Identity = { readonly account: string; readonly arn: string };

export type IdentityResult =
	| { readonly ok: true; readonly identity: Identity }
	| {
			readonly ok: false;
			readonly reason: "sso-expired" | "no-credentials" | "error";
			readonly detail: string;
	  };

/** Who the profile (or the ambient chain when omitted) is, according to STS. */
export async function resolveIdentity(
	options: { readonly profile?: string; readonly region?: string } = {},
	send: (
		profile?: string,
		region?: string,
	) => Promise<{
		Account?: string | undefined;
		Arn?: string | undefined;
	}> = defaultSend,
): Promise<IdentityResult> {
	try {
		const result = await send(options.profile, options.region);
		if (!result.Account || !result.Arn)
			return { ok: false, reason: "error", detail: "STS returned no identity" };
		return { ok: true, identity: { account: result.Account, arn: result.Arn } };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (
			/sso|token.*(expired|invalid)|login/iu.test(message) ||
			isAwsError(error, "SSOTokenProviderFailure")
		) {
			return { ok: false, reason: "sso-expired", detail: message };
		}
		if (
			/could not load credentials|credential/iu.test(message) ||
			isAwsError(error, "CredentialsProviderError")
		) {
			return { ok: false, reason: "no-credentials", detail: message };
		}
		return { ok: false, reason: "error", detail: message };
	}
}

async function defaultSend(
	profile?: string,
	region?: string,
): Promise<{ Account?: string | undefined; Arn?: string | undefined }> {
	const client = new STSClient({
		region: region ?? process.env.AWS_REGION ?? "us-east-1",
		...(profile ? { credentials: fromIni({ profile }) } : {}),
	});
	return client.send(new GetCallerIdentityCommand({}));
}

export function hasAwsCli(): boolean {
	return spawnSync("aws", ["--version"], { encoding: "utf8" }).status === 0;
}

/** Run an interactive AWS CLI command with the terminal attached. Returns whether it succeeded. */
export function runAwsCli(args: readonly string[]): boolean {
	return spawnSync("aws", [...args], { stdio: "inherit" }).status === 0;
}

export const ssoLogin = (profile: string) =>
	runAwsCli(["sso", "login", "--profile", profile]);
export const configureSso = () => runAwsCli(["configure", "sso"]);
export const configureKeys = (profile: string) =>
	runAwsCli(["configure", "--profile", profile]);

const escapeRegExp = (value: string) =>
	value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Write an access-key profile into the AWS CLI's files without the CLI:
 * keys into ~/.aws/credentials, region into ~/.aws/config. Replaces an
 * existing section of the same name.
 */
export function writeKeyProfile(
	profile: {
		readonly name: string;
		readonly accessKeyId: string;
		readonly secretAccessKey: string;
		readonly region?: string;
	},
	home: string = homedir(),
): void {
	const { mkdirSync, writeFileSync, chmodSync } =
		require("node:fs") as typeof import("node:fs");
	const directory = join(home, ".aws");
	mkdirSync(directory, { recursive: true });
	const upsert = (path: string, header: string, body: string) => {
		const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
		const pattern = new RegExp(
			`^\\[${escapeRegExp(header)}\\]\\n(?:(?!\\[).*\\n?)*`,
			"mu",
		);
		const section = `[${header}]\n${body}\n`;
		const next = pattern.test(existing)
			? existing.replace(pattern, section)
			: `${existing.trimEnd()}${existing ? "\n\n" : ""}${section}`;
		writeFileSync(path, next, { mode: 0o600 });
		chmodSync(path, 0o600);
	};
	upsert(
		join(directory, "credentials"),
		profile.name,
		`aws_access_key_id = ${profile.accessKeyId}\naws_secret_access_key = ${profile.secretAccessKey}`,
	);
	if (profile.region) {
		upsert(
			join(directory, "config"),
			profile.name === "default" ? "default" : `profile ${profile.name}`,
			`region = ${profile.region}`,
		);
	}
}
