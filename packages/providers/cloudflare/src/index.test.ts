import * as pulumi from "@pulumi/pulumi";
import { describe, expect, it } from "vitest";
import { cloudflare } from "./index.ts";

type Recorded = {
	readonly type: string;
	readonly name: string;
	readonly inputs: Record<string, unknown>;
};
const resources: Recorded[] = [];
const invokes: { token: string; inputs: Record<string, unknown> }[] = [];

pulumi.runtime.setMocks({
	newResource: (args) => {
		resources.push({ type: args.type, name: args.name, inputs: args.inputs });
		return { id: `${args.name}-id`, state: { ...args.inputs } };
	},
	call: (args) => {
		invokes.push({ token: args.token, inputs: args.inputs });
		if (args.token.includes("getZones")) {
			return {
				results:
					args.inputs.name === "example.com"
						? [{ id: "cfzone1", name: "example.com", status: "active" }]
						: [],
			};
		}
		return args.inputs;
	},
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const value = <T>(output: pulumi.Output<T>) =>
	new Promise<T>((resolve) => output.apply(resolve));
const context = {
	stage: "dev",
	prefix: "shop-dev",
	readSecret: (name: string) => {
		if (name !== "CloudflareApiToken") throw new Error(`unset ${name}`);
		return "cf-token";
	},
};

describe("cloudflare", () => {
	it("asks for the API token secret", () => {
		expect(cloudflare().requiredSecrets).toEqual(["CloudflareApiToken"]);
		expect(cloudflare({ tokenSecret: "CfToken" }).requiredSecrets).toEqual([
			"CfToken",
		]);
	});

	it("finds the nearest zone through the API", async () => {
		expect(
			await cloudflare().zone("preview.shop.example.com", context),
		).toEqual({ id: "cfzone1", name: "example.com" });
		expect(
			invokes
				.filter((call) => call.token.includes("getZones"))
				.map((call) => call.inputs.name),
		).toEqual(["preview.shop.example.com", "shop.example.com", "example.com"]);
		await expect(
			cloudflare().zone("preview.other.test", context),
		).rejects.toThrow(/No Cloudflare zone .* "preview.other.test"/u);
		expect(
			await cloudflare({ zoneId: "z9" }).zone("preview.other.test", context),
		).toEqual({ id: "z9", name: "preview.other.test" });
	});

	it("creates DNS-only records without trailing dots and passes the token to its provider", async () => {
		const dns = cloudflare();
		const record = dns.record(
			"shop-dev-preview-cert-validation",
			{
				zone: { id: "cfzone1", name: "example.com" },
				name: pulumi.output("_abc.preview.shop.example.com."),
				type: "CNAME",
				value: pulumi.output("_def.acm-validations.aws."),
			},
			context,
		);
		await settle();
		const [created] = resources.filter(
			(resource) => resource.type === "cloudflare:index/dnsRecord:DnsRecord",
		);
		expect(created?.inputs).toMatchObject({
			zoneId: "cfzone1",
			name: "_abc.preview.shop.example.com",
			type: "CNAME",
			content: "_def.acm-validations.aws",
			ttl: 60,
			proxied: false,
		});
		expect(await value(record.fqdn)).toBe("_abc.preview.shop.example.com");
		const [provider] = resources.filter(
			(resource) => resource.type === "pulumi:providers:cloudflare",
		);
		expect(provider?.name).toBe("shop-dev-cloudflare");
		// The mocks unwrap secrets; the provider wraps the token with pulumi.secret() on the way in.
		expect(JSON.stringify(provider?.inputs.apiToken)).toContain("cf-token");
	});
});
