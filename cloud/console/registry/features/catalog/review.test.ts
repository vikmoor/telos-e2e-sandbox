import type { ApplicationModel, StoryboardReport } from "@telos/compiler";
import { useTestApp } from "telos/testing";
import { describe, expect, it } from "vitest";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { call, SESSION_KEY } from "~registry/testing/support.ts";

const host = memoryHost();
const app = useTestApp({
	ports: { Host: host },
	secrets: { ConsoleSessionKey: SESSION_KEY },
});

function sampleModel(versionLabel: string): ApplicationModel {
	return {
		version: 1,
		application: "shop",
		modules: [
			{
				name: "shop",
				file: "shop/shop.module.ts",
				dependsOn: [],
				observedDependencies: [],
				endpoints: [
					{
						name: "placeOrder",
						address: "shop.placeOrder",
						file: "shop/features/placeOrder/placeOrder.api.ts",
						mode: "command",
						description: versionLabel,
						outputType: "Order",
						errors: [{ kind: "insufficientStock", status: 409 }],
						expose: true,
						http: { method: "POST", path: "/orders" },
						declaration: "defined",
						implementation: "ok",
						observedFlows: {
							calls: [],
							enqueues: ["shop.announceOrder"],
							ports: [],
							unitOfWork: [
								{
									database: "Shop",
									repositories: ["Orders", "Products"],
									enqueues: ["shop.announceOrder"],
								},
							],
						},
					},
				],
				ports: [],
			},
		],
		domain: [],
		behaviorTests: [],
		compatibility: [],
		contractBoundaries: [],
	};
}

const sampleStoryboard: StoryboardReport = {
	version: 1,
	application: "shop",
	generatedAt: "2026-01-01T00:00:00.000Z",
	scenarios: [
		{
			file: "shop/testing/order.test.ts",
			name: "places an order atomically",
			status: "passed",
			durationMs: 4.2,
			steps: [
				{
					id: 1,
					kind: "command",
					target: "shop.placeOrder",
					status: "ok",
					durationMs: 3.1,
					children: [
						{
							id: 2,
							kind: "transaction",
							target: "Shop",
							status: "committed",
							durationMs: 2.8,
							children: [
								{
									id: 3,
									kind: "enqueue",
									target: "shop.announceOrder",
									status: "ok",
									durationMs: 0,
									meta: { via: "outbox" },
									children: [],
								},
							],
						},
					],
				},
			],
		},
	],
};

describe("Console domain model & storyboard review APIs", () => {
	it("returns null gracefully when no model or storyboard was recorded for a fingerprint", async () => {
		const modelRes = await call<{ model: unknown; diff: unknown }>(
			app,
			"GET",
			"/projects/shop/models/missing",
		);
		expect(modelRes.status).toBe(200);
		expect(modelRes.body).toEqual({ model: null, diff: null });

		const sbRes = await call<{ storyboard: unknown }>(
			app,
			"GET",
			"/projects/shop/storyboards/missing",
		);
		expect(sbRes.status).toBe(200);
		expect(sbRes.body).toEqual({ storyboard: null });
	});

	it("returns stored domain models, computes semantic diff against compareTo, and flattens storyboards cleanly", async () => {
		await host.records.putModel?.("shop", "fp-base", sampleModel("v1"));
		await host.records.putModel?.("shop", "fp-pr", sampleModel("v2"));
		await host.records.putStoryboard?.("shop", "fp-pr", sampleStoryboard);

		const modelRes = await call<{
			model: ApplicationModel;
			diff: { changes: { target: string; field?: string }[] } | null;
		}>(app, "GET", "/projects/shop/models/fp-pr?compareTo=fp-base");
		expect(modelRes.status).toBe(200);
		expect(modelRes.body.model.application).toBe("shop");
		expect(modelRes.body.diff?.changes).toContainEqual(
			expect.objectContaining({
				target: "shop.placeOrder",
				field: "description",
			}),
		);

		const sbRes = await call<{
			storyboard: {
				scenarios: {
					steps: {
						id: number;
						parentId: number | null;
						depth: number;
						kind: string;
					}[];
				}[];
			};
		}>(app, "GET", "/projects/shop/storyboards/fp-pr");
		expect(sbRes.status).toBe(200);
		expect(sbRes.body.storyboard.scenarios[0]?.steps).toEqual([
			expect.objectContaining({
				id: 1,
				parentId: null,
				depth: 0,
				kind: "command",
			}),
			expect.objectContaining({
				id: 2,
				parentId: 1,
				depth: 1,
				kind: "transaction",
			}),
			expect.objectContaining({
				id: 3,
				parentId: 2,
				depth: 2,
				kind: "enqueue",
			}),
		]);
	});
});
