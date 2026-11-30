import { afterEach, expect, it, vi } from "vitest";
import { HttpGitHub } from "./github.http.ts";

afterEach(() => vi.unstubAllGlobals());

it("adds a dedicated ruleset without replacing other repository protections and pins merge SHA", async () => {
	const calls: { url: string; body?: unknown; method?: string }[] = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		calls.push({
			url,
			...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
			...(init.method ? { method: init.method } : {}),
		});
		if (url.includes("rulesets?"))
			return Response.json([
				{ id: 1, name: "Company policy" },
				{ id: 42, name: "Telos: main" },
			]);
		return Response.json({ merged: true, message: "Merged" });
	});
	const gh = new HttpGitHub();
	await gh.protectBranch("token", "acme/shop", "main", 4242, ["Telos / shop"]);
	expect(calls[1]).toMatchObject({
		url: "https://api.github.com/repos/acme/shop/rulesets/42",
		method: "PUT",
		body: {
			enforcement: "active",
			bypass_actors: [],
			conditions: { ref_name: { include: ["refs/heads/main"] } },
			rules: expect.arrayContaining([
				{
					type: "required_status_checks",
					parameters: {
						strict_required_status_checks_policy: true,
						required_status_checks: [
							{ context: "Telos / shop", integration_id: 4242 },
						],
					},
				},
			]),
		},
	});
	await gh.mergePullRequest("token", "acme/shop", 5, "reviewed-sha");
	expect(calls[2]?.body).toEqual({
		sha: "reviewed-sha",
		merge_method: "squash",
	});
});
