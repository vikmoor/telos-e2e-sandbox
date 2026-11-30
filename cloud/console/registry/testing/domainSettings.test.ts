import type { EnvironmentSpec } from "telos/platform";
import { expect, it } from "vitest";
import { withDomains } from "../../web/src/domainSettings.ts";

const spec: EnvironmentSpec = {
	branch: "main",
	deploy: "on-push",
	provider: { aws: { region: "us-east-2" } },
	services: { databases: { Shop: { neon: { connection: "neon" } } } },
	previews: {
		ttl: "7d",
		max: 3,
		data: "fork",
		url: "https://{stage}.telos.example.com",
	},
	dns: { cloudflare: { connection: "cloudflare", zoneId: "old-zone" } },
};

it("edits preview domains without losing preview policy or resource settings", () => {
	const next = withDomains(spec, {
		url: " https://{stage}.new.example.com ",
		dns: "cloudflare",
		connection: "cloudflare:work",
		zoneId: " new-zone ",
	});
	expect(next).toEqual({
		...spec,
		previews: { ...spec.previews, url: "https://{stage}.new.example.com" },
		dns: { cloudflare: { connection: "cloudflare:work", zoneId: "new-zone" } },
	});
	expect(spec.dns?.cloudflare?.zoneId).toBe("old-zone");
});

it("clears a custom URL and resets DNS to the environment account", () => {
	const next = withDomains(spec, {
		url: "",
		dns: "environment",
		connection: "",
		zoneId: "",
	});
	expect(next).not.toHaveProperty("dns");
	expect(next.previews).toEqual({ ttl: "7d", max: 3, data: "fork" });
	expect(next.services).toEqual(spec.services);
});

it("switches DNS providers without carrying over provider-specific fields", () => {
	expect(
		withDomains(spec, {
			url: spec.previews?.url ?? "",
			dns: "route53",
			connection: "aws:dns",
			zoneId: "",
		}).dns,
	).toEqual({ route53: { connection: "aws:dns" } });
});

it("does not enable previews when saving DNS for an environment with previews off", () => {
	const { previews: _previews, ...withoutPreviews } = spec;
	expect(
		withDomains(withoutPreviews, {
			url: "",
			dns: "cloudflare",
			connection: "cloudflare",
			zoneId: "",
		}),
	).not.toHaveProperty("previews");
});
