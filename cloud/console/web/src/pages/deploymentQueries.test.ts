import { QueryClient } from "@tanstack/react-query";
import { configureBrowserApi } from "telos/browser";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceInfo } from "../session.ts";
import { deployListOptions } from "./deploymentQueries.ts";
import { environmentDeployOptions } from "./useEnvironmentDeploys.ts";

const alpha = {
	id: "1",
	name: "Alpha",
	slug: "alpha",
	role: "owner",
	createdAt: "",
} satisfies WorkspaceInfo;

const beta = { ...alpha, id: "2", slug: "beta" };

afterEach(() => {
	configureBrowserApi({});
});

it("shares concurrent deploy list requests within one scope and isolates workspace and target", async () => {
	const transport = vi.fn(async (url: string, init: RequestInit) =>
		Response.json({
			deploys: [],
			scope: new Headers(init.headers).get("x-telos-workspace"),
			url,
		}),
	);
	configureBrowserApi({
		headers: { "x-telos-workspace": beta.slug },
		fetch: transport,
	});
	const client = new QueryClient();
	const [first, duplicate, otherWorkspace, target] = await Promise.all([
		client.fetchQuery(deployListOptions(alpha, "shop")),
		client.fetchQuery(deployListOptions(alpha, "shop")),
		client.fetchQuery(deployListOptions(beta, "shop")),
		client.fetchQuery(deployListOptions(alpha, "shop", "prod")),
	]);
	expect(transport).toHaveBeenCalledTimes(3);
	for (const [, request] of transport.mock.calls) {
		expect(request.signal).toBeInstanceOf(AbortSignal);
	}
	expect(first).toBe(duplicate);
	expect(first).toMatchObject({
		scope: "alpha",
		url: "/projects/shop/deploys",
	});
	expect(otherWorkspace).toMatchObject({ scope: "beta" });
	expect(target).toMatchObject({
		url: "/projects/shop/deploys?environment=prod",
	});
});

it("does not replace cached deployments after a failed refresh", async () => {
	configureBrowserApi({
		fetch: vi
			.fn()
			.mockResolvedValueOnce(Response.json({ deploys: [] }))
			.mockResolvedValueOnce(
				Response.json({ error: "temporary failure" }, { status: 503 }),
			),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const options = deployListOptions(alpha, "shop");
	const previous = await client.fetchQuery(options);
	await expect(client.fetchQuery(options)).rejects.toThrow();
	expect(client.getQueryData(options.queryKey)).toBe(previous);
});

it("reads the latest environment activity with the list and keeps its final log", async () => {
	let listStatus = "queued";
	let activityStatus = "running";
	const transport = vi.fn(async (url: string) => {
		if (url.endsWith("/activity")) {
			return Response.json({
				status: activityStatus,
				log: activityStatus === "running" ? "Building" : "Published",
			});
		}
		return Response.json({
			deploys: [
				{
					id: "attempt-1",
					kind: "run",
					action: "deploy",
					status: listStatus,
					target: { kind: "environment", name: "prod" },
				},
			],
		});
	});
	configureBrowserApi({ fetch: transport });
	const client = new QueryClient();
	const options = environmentDeployOptions(alpha, "shop", "prod");
	const running = await client.fetchQuery(options);
	expect(running.deploys[0]?.status).toBe("running");
	expect(running.activity?.id).toBe("attempt-1");

	listStatus = "succeeded";
	activityStatus = "succeeded";
	const ended = await client.fetchQuery(options);
	expect(ended.activity?.value).toMatchObject({
		status: "succeeded",
		log: "Published",
	});

	const seen = client.getQueryData(options.queryKey);
	const idle = await client.fetchQuery(options);
	expect(idle.activity).toEqual(ended.activity);
	expect(client.getQueryData(options.queryKey)).toBe(seen);
	expect(transport).toHaveBeenCalledTimes(5);
});
