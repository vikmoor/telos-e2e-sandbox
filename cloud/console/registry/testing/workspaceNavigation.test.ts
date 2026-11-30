import { expect, it } from "vitest";
import { href, parse } from "../../web/src/routes.ts";

it("uses the device code from the hash before falling back to the outer query", () => {
	expect(parse("#/device?user_code=HASH", "?user_code=OUTER")).toEqual({
		page: "device",
		userCode: "HASH",
	});
	expect(parse("#/w/demo/device", "?user_code=OUTER")).toEqual({
		page: "device",
		userCode: "OUTER",
	});
});

it("opens projects on their environments and keeps the project pages addressable", () => {
	expect(parse(href.openProject("my shop"))).toEqual({
		page: "project",
		project: "my shop",
		tab: "open",
	});
	expect(parse(href.project("shop"))).toEqual({
		page: "project",
		project: "shop",
		tab: "environments",
	});
	expect(parse(href.project("shop", "deploys"))).toEqual({
		page: "project",
		project: "shop",
		tab: "deploys",
	});
	expect(parse("#/apps/shop/previews")).toEqual({
		page: "project",
		project: "shop",
		tab: "environments",
	});
	expect(parse("#/projects/shop/activity")).toEqual({
		page: "project",
		project: "shop",
		tab: "deploys",
	});
});

it("preserves environment context across views and old overview links", () => {
	for (const tab of [
		"overview",
		"deploys",
		"previews",
		"secrets",
		"settings",
	]) {
		expect(parse(href.environment("my app", "prod", tab))).toEqual({
			page: "environment",
			project: "my app",
			environment: "prod",
			tab,
		});
	}
	// Resources are cards on the overview's canvas now, so an old link to the Resources tab lands there.
	expect(parse("#/apps/shop/env/prod/resources")).toEqual({
		page: "environment",
		project: "shop",
		environment: "prod",
		tab: "overview",
	});
	expect(
		parse(href.preview("shop", "prod", "demo", "resources")),
	).toMatchObject({ page: "preview", preview: "demo", tab: "overview" });
	expect(parse("#/apps/shop/stages/prod/deployments")).toEqual({
		page: "environment",
		project: "shop",
		environment: "prod",
		tab: "deploys",
	});
});

it("gives PR previews one canonical page and redirects old links", () => {
	const expected = { page: "pull", project: "shop", number: 42 };
	expect(href.preview("shop", "dev", "pr-42")).toBe("#/projects/shop/pulls/42");
	expect(parse(href.pull("shop", 42))).toEqual(expected);
	expect(parse("#/apps/shop/env/pr-42/secrets")).toEqual(expected);
	expect(parse("#/projects/shop/env/dev/previews/pr-42/deploys")).toEqual(
		expected,
	);
	expect(parse("#/projects/shop/env/dev/previews/pr-42/settings")).toEqual(
		expected,
	);
});

it("round trips a selected deployment attempt within its environment", () => {
	const attemptId = "2026-11-23T12:34:56.123Z/attempt+1";
	expect(parse(href.deploymentAttempt("a shop", "staging", attemptId))).toEqual(
		{
			page: "environment",
			project: "a shop",
			environment: "staging",
			tab: "deploys",
			attemptId,
		},
	);
	expect(parse("#/projects/shop/env/staging/secrets?attempt=ignored")).toEqual({
		page: "environment",
		project: "shop",
		environment: "staging",
		tab: "secrets",
	});
});

it("uses project URLs, preserves old application links, and separates the project index from landing", () => {
	expect(href.project("shop")).toBe("#/projects/shop");
	expect(parse("#/apps/shop")).toEqual(parse("#/projects/shop"));
	expect(parse("#/")).toEqual({ page: "home" });
	expect(parse(href.projects())).toEqual({ page: "projects" });
	expect(parse(href.project("shop", "new-environment"))).toEqual({
		page: "project",
		project: "shop",
		tab: "new-environment",
	});
	expect(parse(href.connections())).toEqual({
		page: "connections",
		section: "connections",
	});
	expect(parse("#/settings/accounts")).toEqual({
		page: "connections",
		section: "connections",
	});
	expect(parse("#/settings/git")).toEqual({
		page: "connections",
		section: "git",
	});
});
