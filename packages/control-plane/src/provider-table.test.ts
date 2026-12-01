import {
	connectionOptionProblems,
	externalDatabaseProvider,
	forksOn,
	KNOWN_PROVIDERS,
	PROVIDER_PACKAGES,
	type Provider,
	packageForks,
	packageLegacySecret,
	placeableOn,
	providerCapabilities,
} from "telos/platform";
import { describe, expect, it } from "vitest";
import { aws, route53 } from "../../providers/aws/src/index.ts";
import { cloudflare } from "../../providers/cloudflare/src/index.ts";
import { local } from "../../providers/local/src/index.ts";
import { neon } from "../../providers/neon/src/index.ts";
import { upstash } from "../../providers/upstash/src/index.ts";

/**
 * `PROVIDER_PACKAGES` states what each bundled package realizes; each
 * package's `Provider.supports` states it again as the implementation's
 * own word. They must agree, or validation and the console's pickers offer
 * something the package cannot do (or hide something it can).
 */
describe("the provider table and the bundled packages", () => {
	const components: Record<string, Provider> = {
		aws: aws({ region: "us-east-2" }),
		local: local(),
		neon: neon(),
		upstash: upstash({ email: "developer@example.test" }),
		external: externalDatabaseProvider,
	};

	it("lists each component package with exactly the kinds it supports", () => {
		for (const [name, provider] of Object.entries(components)) {
			expect(provider.name).toBe(name);
			expect(
				[...PROVIDER_PACKAGES[name as keyof typeof PROVIDER_PACKAGES].kinds]
					.slice()
					.sort(),
			).toEqual([...provider.supports].sort());
		}
	});

	it("says which packages fork a kind, as each package does: only Neon's databases", () => {
		for (const [name, provider] of Object.entries(components))
			for (const kind of provider.supports)
				expect(packageForks(name, kind)).toBe(
					provider.forks?.includes(kind as "database") ?? false,
				);
		expect(forksOn({ neon: {} }, "database")).toBe(true);
		expect(forksOn({ aws: { region: "us-east-2" } }, "database")).toBe(false);
		expect(forksOn({ external: {} }, "database")).toBe(false);
	});

	it("lists the DNS packages as DNS only", () => {
		const dns = {
			cloudflare: cloudflare(),
			route53: route53(),
		};
		for (const [name, provider] of Object.entries(dns)) {
			expect(provider.name).toBe(name);
			expect("supports" in provider).toBe(false);
			expect(KNOWN_PROVIDERS[name]).toEqual(["dns"]);
		}
	});

	it("has a package for every entry and no other", () => {
		expect(Object.keys(PROVIDER_PACKAGES).sort()).toEqual(
			[...Object.keys(components), "cloudflare", "route53"].sort(),
		);
	});

	it("derives what a document may use each package as", () => {
		expect(KNOWN_PROVIDERS).toEqual({
			aws: ["provider", "runtime", "database", "bucket", "webApp"],
			local: ["provider"],
			neon: ["database"],
			upstash: ["cache"],
			external: ["database"],
			cloudflare: ["dns"],
			route53: ["dns"],
		});
		expect(placeableOn("database")).toEqual(["aws", "neon", "external"]);
		expect(placeableOn("bucket")).toEqual(["aws"]);
		expect(placeableOn("cache")).toEqual(["upstash"]);
		expect(placeableOn("runtime")).toEqual(["aws"]);
		expect(providerCapabilities("aws")).toEqual([
			"runtime",
			"database",
			"bucket",
			"webApp",
			"dns",
		]);
		expect(providerCapabilities("neon")).toEqual(["database"]);
		expect(providerCapabilities("resend")).toEqual(["email"]);
		expect(providerCapabilities("github")).toEqual(["source"]);
	});

	it("names each package's legacy key secret and connection vendor from the table", () => {
		expect(
			Object.fromEntries(
				Object.keys(PROVIDER_PACKAGES).map((name) => [
					name,
					packageLegacySecret(name) ?? null,
				]),
			),
		).toEqual({
			aws: null,
			local: null,
			neon: "NeonApiKey",
			upstash: "UpstashApiKey",
			external: null,
			cloudflare: "CloudflareApiToken",
			route53: null,
		});
		expect(
			connectionOptionProblems("route53", { connection: "neon:work" }, "dns"),
		).toEqual(["dns: connection must belong to aws."]);
	});
});
