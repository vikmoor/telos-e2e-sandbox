import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	listProfiles,
	parseProfiles,
	resolveIdentity,
	writeKeyProfile,
} from "./credentials.ts";

describe("parseProfiles", () => {
	it("reads config and credentials sections, marking SSO profiles", () => {
		const config = `
[default]
region = us-east-1

[profile dev]
sso_session = acme
sso_account_id = 123456789012
region = us-east-2

[profile ci]
role_arn = arn:aws:iam::1:role/ci

[sso-session acme]
sso_start_url = https://acme.awsapps.com/start
sso_region = us-east-1
`;
		const credentials = `
[default]
aws_access_key_id = AKIA
aws_secret_access_key = x

[legacy]
aws_access_key_id = AKIA2
`;
		expect(parseProfiles(config, credentials)).toEqual([
			{ name: "ci", sso: false, source: "config" },
			{
				name: "default",
				region: "us-east-1",
				sso: false,
				source: "credentials",
			},
			{ name: "dev", region: "us-east-2", sso: true, source: "config" },
			{ name: "legacy", sso: false, source: "credentials" },
		]);
	});
});

describe("resolveIdentity", () => {
	it("returns the identity STS reports", async () => {
		const result = await resolveIdentity({ profile: "dev" }, async () => ({
			Account: "123456789012",
			Arn: "arn:aws:sts::123456789012:assumed-role/Dev/x",
		}));
		expect(result).toEqual({
			ok: true,
			identity: {
				account: "123456789012",
				arn: "arn:aws:sts::123456789012:assumed-role/Dev/x",
			},
		});
	});

	it("classifies an expired SSO session and missing credentials", async () => {
		const expired = await resolveIdentity({ profile: "dev" }, async () => {
			throw new Error(
				"The SSO session associated with this profile has expired or is otherwise invalid.",
			);
		});
		expect(expired).toMatchObject({ ok: false, reason: "sso-expired" });
		const none = await resolveIdentity({}, async () => {
			throw Object.assign(
				new Error("Could not load credentials from any providers"),
				{ name: "CredentialsProviderError" },
			);
		});
		expect(none).toMatchObject({ ok: false, reason: "no-credentials" });
	});
});

describe("writeKeyProfile", () => {
	it("writes keys and region into the AWS CLI's files and replaces an existing section", () => {
		const home = mkdtempSync(join(tmpdir(), "telos-aws-home-"));
		try {
			writeKeyProfile(
				{
					name: "telos",
					accessKeyId: "AKIA1",
					secretAccessKey: "s1",
					region: "us-east-2",
				},
				home,
			);
			writeKeyProfile(
				{ name: "other", accessKeyId: "AKIA2", secretAccessKey: "s2" },
				home,
			);
			writeKeyProfile(
				{
					name: "telos",
					accessKeyId: "AKIA3",
					secretAccessKey: "s3",
					region: "eu-west-1",
				},
				home,
			);
			const credentials = readFileSync(
				join(home, ".aws", "credentials"),
				"utf8",
			);
			expect(credentials).toContain(
				"[telos]\naws_access_key_id = AKIA3\naws_secret_access_key = s3",
			);
			expect(credentials).toContain("[other]\naws_access_key_id = AKIA2");
			expect(credentials).not.toContain("AKIA1");
			expect(readFileSync(join(home, ".aws", "config"), "utf8")).toContain(
				"[profile telos]\nregion = eu-west-1",
			);
			expect(
				listProfiles(home).map((profile) => [profile.name, profile.region]),
			).toEqual([
				["other", undefined],
				["telos", "eu-west-1"],
			]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
