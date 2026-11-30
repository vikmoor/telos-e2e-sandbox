import * as pulumi from "@pulumi/pulumi";
import { describe, expect, it } from "vitest";
import { route53 } from "./dns.ts";

const providers: Record<string, unknown>[] = [];
const invokes: { token: string; inputs: Record<string, unknown> }[] = [];
pulumi.runtime.setMocks({
	newResource: (args) => {
		if (args.type === "pulumi:providers:aws") providers.push(args.inputs);
		return {
			id: `${args.name}-id`,
			state: { ...args.inputs, fqdn: `${args.inputs.name}` },
		};
	},
	call: (args) => {
		invokes.push({ token: args.token, inputs: args.inputs });
		if (args.token.includes("getZone")) {
			if (args.inputs.name !== "example.com") throw new Error("no such zone");
			return { ...args.inputs, zoneId: "ZEXAMPLE", id: "ZEXAMPLE" };
		}
		return args.inputs;
	},
});

const context = { stage: "dev", prefix: "shop-dev", readSecret: () => "" };

describe("route53", () => {
	it("walks up to the nearest hosted zone", async () => {
		expect(await route53().zone("preview.shop.example.com", context)).toEqual({
			id: "ZEXAMPLE",
			name: "example.com",
		});
		expect(
			invokes
				.filter((call) => call.token.includes("getZone"))
				.map((call) => call.inputs.name),
		).toEqual(["preview.shop.example.com", "shop.example.com", "example.com"]);
	});

	it("explains when no zone holds the domain", async () => {
		await expect(route53().zone("preview.other.test", context)).rejects.toThrow(
			/No Route 53 hosted zone .* "preview.other.test"/u,
		);
	});
});

it("uses the selected AWS connection role for Route 53", async () => {
	const assumeRole = {
		roleArn: "arn:aws:iam::222222222222:role/telos-link-dns",
		externalId: "external",
	};
	await route53({ assumeRole }).zone("example.com", {
		...context,
		prefix: "dns-linked",
	});
	expect(
		providers.some((provider) =>
			(JSON.stringify(provider.assumeRoles) ?? "").includes(assumeRole.roleArn),
		),
	).toBe(true);
});
