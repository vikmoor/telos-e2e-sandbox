import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { compileApplication } from "./compile.ts";
import { compileDesign, writeDesignArtifacts } from "./design.ts";

const shopExampleRoot = resolve(import.meta.dirname, "../../../examples/shop");
const cliEntry = resolve(import.meta.dirname, "../../cli/src/bin/telos.ts");

function copyShopWorkspace(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cpSync(shopExampleRoot, dir, {
		recursive: true,
		filter: (src) =>
			!src.includes("/node_modules") &&
			!src.includes("/.telos") &&
			!src.includes("/web/dist"),
	});
	const srcNodeModules = join(shopExampleRoot, "node_modules");
	if (existsSync(srcNodeModules)) {
		symlinkSync(srcNodeModules, join(dir, "node_modules"), "dir");
	}
	const srcWebNodeModules = join(shopExampleRoot, "web", "node_modules");
	if (existsSync(srcWebNodeModules)) {
		symlinkSync(srcWebNodeModules, join(dir, "web", "node_modules"), "dir");
	}
	const tsconfigPath = join(dir, "tsconfig.json");
	if (existsSync(tsconfigPath)) {
		const parsed = JSON.parse(readFileSync(tsconfigPath, "utf8")) as {
			extends?: string;
			compilerOptions?: Record<string, unknown>;
		};
		parsed.extends = resolve(shopExampleRoot, "../../tsconfig.base.json");
		parsed.compilerOptions = {
			...parsed.compilerOptions,
			typeRoots: [resolve(shopExampleRoot, "../../node_modules/@types")],
		};
		writeFileSync(tsconfigPath, `${JSON.stringify(parsed, null, "\t")}\n`);
	}
	const webTsconfigPath = join(dir, "web", "tsconfig.json");
	if (existsSync(webTsconfigPath)) {
		const raw = readFileSync(webTsconfigPath, "utf8");
		writeFileSync(
			webTsconfigPath,
			raw.replace(
				"../../../tsconfig.base.json",
				resolve(shopExampleRoot, "../../tsconfig.base.json"),
			),
		);
	}
	return dir;
}

describe("Milestone 3: boundaries, contract_unknown, web consumers, and degraded design tests", () => {
	it("flags repository-owned contract types and checks web consumers on examples/shop", () => {
		const result = compileDesign(shopExampleRoot, { checkWeb: true });
		// recordSalesSnapshot imports SalesSnapshot from snapshots.repository.ts!
		expect(result.contractBoundaries).toContainEqual(
			expect.objectContaining({
				address: "reports.recordSalesSnapshot",
				typeName: "SalesSnapshot",
				ownerKind: "repository",
			}),
		);
		expect(result.webConsumers).toEqual([
			{
				name: "Shop",
				directory: "web",
				status: "ok",
				diagnostics: [],
			},
		]);
	}, 30_000);

	describe("strict module boundaries & pureDomain", () => {
		const workspace = copyShopWorkspace("telos-boundaries-");
		afterAll(() => rmSync(workspace, { recursive: true, force: true }));

		it("enforces resource ownership, cross-module type imports, and opt-in pureDomain", () => {
			const reportsModPath = join(workspace, "reports/reports.module.ts");
			const shopModPath = join(workspace, "shop/shop.module.ts");
			const salesSummaryPath = join(
				workspace,
				"reports/features/salesSummary/salesSummary.api.ts",
			);
			const orderDomainPath = join(workspace, "shop/domain/order.ts");

			const origReportsMod = readFileSync(reportsModPath, "utf8");
			const origShopMod = readFileSync(shopModPath, "utf8");
			const origSalesSummary = readFileSync(salesSummaryPath, "utf8");
			const origOrderDomain = readFileSync(orderDomainPath, "utf8");

			// Enable dependsOn on reports and pureDomain on shop — clean shop still passes!
			writeFileSync(
				reportsModPath,
				origReportsMod
					.replace(
						'import { defineModule } from "telos/module";',
						'import { defineModule } from "telos/module";\nimport shop from "~shop/shop.module.ts";',
					)
					.replace(
						'name: "reports",',
						'name: "reports",\n\tdependsOn: [shop],',
					),
			);
			writeFileSync(
				shopModPath,
				origShopMod.replace(
					'name: "shop",',
					'name: "shop",\n\tpureDomain: true,',
				),
			);
			expect(compileApplication(workspace).app.name).toBe("shop");

			// 1. Direct import of another module's repository (even though shop IS in dependsOn!) must fail.
			writeFileSync(
				salesSummaryPath,
				`import { api } from "telos/api";
import { orderRepository } from "~shop/database/repositories/orders.repository.ts";

export const salesSummary = api(
	{ mode: "query", expose: true, method: "GET", path: "/reports/sales" },
	async () => {
		const order = await orderRepository.find("none");
		return { placedOrders: order ? 1 : 0, cancelledOrders: 0, revenueCents: 0 };
	},
);
`,
			);
			expect(() => compileApplication(workspace)).toThrow(
				/TELOS_MODULE_RESOURCE_BOUNDARY/u,
			);
			writeFileSync(salesSummaryPath, origSalesSummary);

			// 2. Cross-module `import type` from a module NOT in dependsOn must fail in design mode too!
			writeFileSync(
				reportsModPath,
				origReportsMod.replace(
					'name: "reports",',
					'name: "reports",\n\tdependsOn: [],',
				),
			);
			writeFileSync(
				salesSummaryPath,
				`import { api } from "telos/api";
import type { OrderSummary } from "~shop/domain/order.ts";

export const salesSummary = api(
	{ mode: "query", expose: true, method: "GET", path: "/reports/sales" },
	async (): Promise<{
		readonly placedOrders: number;
		readonly cancelledOrders: number;
		readonly revenueCents: number;
		readonly sample?: OrderSummary;
	}> => ({ placedOrders: 0, cancelledOrders: 0, revenueCents: 0 }),
);
`,
			);
			expect(() => compileDesign(workspace)).toThrow(
				/TELOS_MODULE_TYPE_DEPENDENCY/u,
			);
			writeFileSync(salesSummaryPath, origSalesSummary);
			writeFileSync(
				reportsModPath,
				origReportsMod
					.replace(
						'import { defineModule } from "telos/module";',
						'import { defineModule } from "telos/module";\nimport shop from "~shop/shop.module.ts";',
					)
					.replace(
						'name: "reports",',
						'name: "reports",\n\tdependsOn: [shop],',
					),
			);

			// 3. Impure import inside pureDomain module's domain/ must fail in design mode!
			writeFileSync(
				orderDomainPath,
				`import type { PgTable } from "drizzle-orm/pg-core";\n${origOrderDomain}\nexport type _Leak = PgTable;\n`,
			);
			expect(() => compileDesign(workspace)).toThrow(/TELOS_PURE_DOMAIN/u);
			writeFileSync(orderDomainPath, origOrderDomain);
		}, 60_000);
	});

	describe("contract_unknown, web consumer drift, and degraded design tests", () => {
		const workspace = copyShopWorkspace("telos-m3-workflow-");
		afterAll(() => rmSync(workspace, { recursive: true, force: true }));

		it("reports contract_unknown for broken legacy endpoints without aborting design mode", () => {
			const handlerPath = join(
				workspace,
				"shop/features/placeOrder/placeOrder.handler.ts",
			);
			const savedHandler = readFileSync(handlerPath, "utf8");
			// placeOrder.api.ts in stock examples/shop has NO explicit output: type<Order>()!
			rmSync(handlerPath);
			try {
				const design = compileDesign(workspace);
				const placeOrder = design.endpoints.find(
					(ep) => ep.address === "shop.placeOrder",
				);
				expect(placeOrder).toMatchObject({
					declaration: "contract_unknown",
					implementation: "uncheckable",
				});
				const clients = Object.entries(design.generated).find(([f]) =>
					f.endsWith("clients.ts"),
				)?.[1];
				expect(clients).toContain("readonly placeOrder: never;");
			} finally {
				writeFileSync(handlerPath, savedHandler);
			}
		}, 30_000);

		it("detects web consumer breakage in web/src/App.tsx when a domain field is renamed", () => {
			const orderPath = join(workspace, "shop/domain/order.ts");
			const savedOrder = readFileSync(orderPath, "utf8");
			const listOrdersPath = join(
				workspace,
				"shop/features/listOrders/listOrders.api.ts",
			);
			const savedListOrders = readFileSync(listOrdersPath, "utf8");
			// Anchor listOrders with explicit output so renaming customerEmail propagates to ~telos/browser!
			writeFileSync(
				listOrdersPath,
				`import { api, type } from "telos/api";
import type { OrderStatus, OrderSummary } from "~shop/domain/order.ts";
import { listOrdersReader } from "./listOrders.reader.ts";

export const listOrders = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/orders",
		input: type<{ readonly status?: OrderStatus }>(),
		output: type<{ readonly orders: readonly OrderSummary[] }>(),
	},
	async (input: { readonly status?: OrderStatus }) => ({
		orders: await listOrdersReader(input),
	}),
);
`,
			);
			writeFileSync(
				orderPath,
				savedOrder.replace(
					"readonly customerEmail: string;",
					"readonly buyerEmail: string;",
				),
			);
			try {
				const design = compileDesign(workspace, { checkWeb: true });
				const shopWeb = design.webConsumers.find((w) => w.name === "Shop");
				expect(shopWeb?.status).toBe("drifted");
				expect(
					shopWeb?.diagnostics.some(
						(d) =>
							d.file?.includes("web/src/App.tsx") &&
							d.message.includes("customerEmail"),
					),
				).toBe(true);
			} finally {
				writeFileSync(orderPath, savedOrder);
				writeFileSync(listOrdersPath, savedListOrders);
			}
		}, 30_000);

		it("runs degraded `telos test --design` against isolated .telos/design while an unimplemented endpoint exists", () => {
			mkdirSync(join(workspace, "shop/features/applyCoupon"), {
				recursive: true,
			});
			writeFileSync(
				join(workspace, "shop/features/applyCoupon/applyCoupon.api.ts"),
				`import { api, type, unimplemented } from "telos/api";
import type { Order } from "~shop/domain/order.ts";

export const applyCoupon = api(
	{
		mode: "command",
		input: type<{ orderId: string; code: string }>(),
		output: type<Order>(),
		errors: ["invalidCoupon"],
	},
	unimplemented(),
);
`,
			);
			const shopModPath = join(workspace, "shop/shop.module.ts");
			const savedShopMod = readFileSync(shopModPath, "utf8");
			writeFileSync(
				shopModPath,
				savedShopMod
					.replace(
						'import { announceOrder } from "./features/announceOrder/announceOrder.api.ts";',
						'import { announceOrder } from "./features/announceOrder/announceOrder.api.ts";\nimport { applyCoupon } from "./features/applyCoupon/applyCoupon.api.ts";',
					)
					.replace(
						"\t\tannounceOrder,",
						"\t\tannounceOrder,\n\t\tapplyCoupon,",
					),
			);

			try {
				// Full build fails because applyCoupon is unimplemented.
				expect(() => compileApplication(workspace)).toThrow(/unimplemented/u);

				// Design artifacts live in .telos/design without touching .telos/gen.
				const design = compileDesign(workspace);
				const artifacts = writeDesignArtifacts(workspace, design);
				expect(artifacts.directory.endsWith(".telos/design")).toBe(true);
				expect(existsSync(join(workspace, ".telos", "gen"))).toBe(false);

				// Running an existing PGlite integration test via `telos test --design` succeeds even though applyCoupon is unimplemented!
				const output = execFileSync(
					"bun",
					[
						cliEntry,
						"test",
						"--design",
						"shop/features/createProduct/createProduct.test.ts",
					],
					{ cwd: workspace, encoding: "utf8" },
				);
				expect(output).toContain("createProduct.test.ts");
			} finally {
				writeFileSync(shopModPath, savedShopMod);
				rmSync(join(workspace, "shop/features/applyCoupon"), {
					recursive: true,
					force: true,
				});
			}
		}, 60_000);
	});
});
