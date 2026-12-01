import type { ApplicationCatalog } from "@telos/compiler";
import type { BuildManifest, Provider } from "telos/platform";
import { describe, expect, it } from "vitest";
import {
	type Assignment,
	assignProviders,
	planDeployment,
	presentKinds,
	requiredSecrets,
	sliceFor,
	stageProviders,
} from "./index.ts";

const catalog: ApplicationCatalog = {
	version: 1,
	application: "shop",
	modules: [
		{
			name: "shop",
			endpoints: [],
			databases: ["Shop"],
			ports: [],
			repositories: [],
			readers: [],
			secrets: ["Hook"],
		},
		{
			name: "reports",
			endpoints: [],
			databases: [],
			ports: [],
			repositories: [],
			readers: [],
			secrets: [],
		},
	],
	databases: [
		{
			name: "Shop",
			module: "shop",
			migrations: ["0000_initial.sql"],
			fingerprint: "m",
		},
	],
	ports: [],
	secrets: ["Hook"],
	webApps: [{ name: "Shop", api: "/api" }],
	routes: [
		{ method: "GET", path: "/products", address: "shop.listProducts" },
		{ method: "GET", path: "/reports/sales", address: "reports.salesSummary" },
	],
	layout: {
		kind: "monolith",
		runtimes: [{ name: "application", modules: ["reports", "shop"] }],
	},
	fingerprint: "cat",
};

const build: BuildManifest = {
	version: 1,
	application: "shop",
	catalogFingerprint: "cat",
	runtimes: [
		{
			name: "application",
			modules: ["reports", "shop"],
			entry: "runtimes/application/index.js",
			sha256: "abc",
		},
	],
	databases: [{ name: "Shop", migrations: "databases/Shop/migrations" }],
	webApps: [{ name: "Shop", assets: "web/Shop", api: "/api", spa: true }],
};

describe("planDeployment", () => {
	it("joins the build with routes, secrets, and web apps for a stage", () => {
		const plan = planDeployment(catalog, build, "local");
		expect(plan.stage).toBe("local");
		expect(plan.runtimes[0]?.routes.map((route) => route.address)).toEqual([
			"shop.listProducts",
			"reports.salesSummary",
		]);
		expect(plan.secrets).toEqual(["Hook"]);
		expect(plan.webApps).toEqual([
			{
				name: "Shop",
				assets: "web/Shop",
				api: "/api",
				spa: true,
				runtime: "application",
			},
		]);
	});

	it("schedules event work on the primary and subscription runtimes", () => {
		const runtime = (name: string, modules: string[]) => ({
			name,
			modules,
			entry: `runtimes/${name}/index.js`,
			sha256: "abc",
		});
		const plan = planDeployment(
			{
				...catalog,
				databases: catalog.databases.map((database) => ({
					...database,
					events: true,
				})),
				modules: catalog.modules.map((module) =>
					module.name === "shop"
						? {
								...module,
								schedules: [
									{
										id: "shop.daily",
										operation: "reports.run",
										everyMs: 60_000,
									},
								],
							}
						: module.name === "reports"
							? {
									...module,
									subscriptions: [
										{ name: "Audit", topic: "Ordered", maxAttempts: 5 },
									],
									mailers: ["Notifications"],
								}
							: module,
				),
			},
			{
				...build,
				runtimes: [
					runtime("shop", ["shop"]),
					runtime("reports", ["reports"]),
					runtime("admin", ["admin"]),
				],
			},
			"prod",
		);
		expect(
			plan.runtimes
				.filter((runtime) => runtime.eventWorker)
				.map(({ name }) => name),
		).toEqual(["shop", "reports"]);
		expect(plan.runtimes.find(({ name }) => name === "reports")).toMatchObject({
			subscriptions: ["Audit"],
			schedules: ["shop.daily"],
			mailers: ["Notifications"],
		});
	});

	it("refuses a build that does not match the catalog", () => {
		expect(() =>
			planDeployment({ ...catalog, fingerprint: "other" }, build, "local"),
		).toThrow(/does not match/u);
	});
});

const provider = (
	name: string,
	supports: Provider["supports"],
	secrets: readonly string[] = [],
): Provider => ({
	name,
	supports,
	requiredSecrets: () => secrets,
	realize: () => ({}),
});

describe("assignProviders", () => {
	const plan = planDeployment(catalog, build, "prod");

	it("gives the application's kinds to the stage provider, and no databases: those are resources", () => {
		const aws = provider("aws", ["database", "runtime", "webApp"]);
		expect(presentKinds(plan)).toEqual(["database", "runtime", "webApp"]);
		expect(assignProviders({ provider: aws }, plan)).toEqual([
			{
				provider: aws,
				main: true,
				kinds: ["runtime", "webApp"],
				names: {
					databases: [],
					runtimes: ["application"],
					webApps: ["Shop"],
				},
			},
		]);
	});

	it("keeps databases with a provider that runs the whole stage by itself", () => {
		const local: Provider = {
			name: "local",
			supports: ["database", "runtime", "webApp"],
			deploy: async () => {
				throw new Error("not called");
			},
		};
		expect(assignProviders({ provider: local }, plan)).toEqual([
			{
				provider: local,
				main: true,
				kinds: ["database", "runtime", "webApp"],
				names: {
					databases: ["Shop"],
					runtimes: ["application"],
					webApps: ["Shop"],
				},
			},
		]);
	});

	it("ignores a database placement and asks no database provider for secrets", () => {
		const aws = provider("aws", ["database", "runtime", "webApp"]);
		const neon = provider("neon", ["database"], ["NeonApiKey"]);
		const assignments = assignProviders(
			{ provider: aws, services: { databases: { Shop: neon } } },
			plan,
		);
		expect(assignments.map((a) => [a.provider.name, a.kinds])).toEqual([
			["aws", ["runtime", "webApp"]],
		]);
		const only = sliceFor(plan, assignments[0] as Assignment);
		expect(only.databases).toEqual([]);
		expect(only.runtimes.map((runtime) => runtime.name)).toEqual([
			"application",
		]);
		expect(requiredSecrets(plan, assignments)).toEqual(["Hook"]);
	});

	it("refuses a provider that cannot realize a kind it was given", () => {
		const neon = provider("neon", ["database"]);
		expect(() => assignProviders({ provider: neon }, plan)).toThrow(
			/"neon" cannot realize runtimes/u,
		);
	});

	it("places one resource on its own provider, leaving the environment's provider for the rest", () => {
		const aws = provider("aws", ["database", "runtime", "webApp"]);
		const pages = provider("pages", ["webApp"], ["PagesToken"]);
		const neon = provider("neon", ["database"]);
		const assignments = assignProviders(
			{ provider: aws, services: { webApps: { Shop: pages } } },
			plan,
		);
		expect(
			assignments.map((a) => [a.provider.name, a.kinds, a.names.webApps]),
		).toEqual([
			["aws", ["runtime"], []],
			["pages", ["webApp"], ["Shop"]],
		]);
		const onPages = sliceFor(plan, assignments[1] as Assignment);
		expect(onPages.webApps.map((app) => app.name)).toEqual(["Shop"]);
		expect(onPages.runtimes).toEqual([]);
		expect(requiredSecrets(plan, assignments)).toEqual(["Hook", "PagesToken"]);
		expect(() =>
			assignProviders(
				{ provider: aws, services: { runtimes: { application: neon } } },
				plan,
			),
		).toThrow(/cannot realize runtimes .* cannot take application/u);
	});
});

describe("stageProviders", () => {
	const plan = planDeployment(catalog, build, "prod");
	it("names each provider the application runs on, its kinds, whether it is the main one, and the secrets it asks for", () => {
		const aws = provider("aws", ["database", "runtime", "webApp"], ["Deploy"]);
		const pages = provider("pages", ["webApp"], ["PagesToken"]);
		expect(
			stageProviders(
				{ provider: aws, services: { webApps: { Shop: pages } } },
				plan,
			),
		).toEqual([
			{
				name: "aws",
				main: true,
				kinds: ["runtime"],
				requiredSecrets: ["Deploy"],
			},
			{
				name: "pages",
				main: false,
				kinds: ["webApp"],
				requiredSecrets: ["PagesToken"],
			},
		]);
	});
});
