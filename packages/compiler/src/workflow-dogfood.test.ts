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
import { buildCatalog } from "./catalog.ts";
import { compileApplication } from "./compile.ts";
import { compileDesign } from "./design.ts";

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

describe("Milestone 4: declarative idempotency, catalog guard, and full two-agent dogfood", () => {
	const workspace = copyShopWorkspace("telos-m4-dogfood-");
	afterAll(() => rmSync(workspace, { recursive: true, force: true }));

	it("runs a full Domain Agent -> Implementation Agent feature lifecycle (idempotent refundOrder) end-to-end", () => {
		// Initialize baseline git commit for `telos diff --against HEAD --domain`.
		execFileSync("git", ["init", "--quiet"], { cwd: workspace });
		execFileSync("git", ["config", "user.email", "test@example.com"], {
			cwd: workspace,
		});
		execFileSync("git", ["config", "user.name", "Test"], { cwd: workspace });
		writeFileSync(join(workspace, ".gitignore"), "node_modules\n.telos\n");
		execFileSync("git", ["add", "-A"], { cwd: workspace });
		execFileSync("git", ["commit", "-m", "baseline", "--quiet"], {
			cwd: workspace,
		});

		// === PHASE 1: DOMAIN AGENT ===
		// 1. Evolve pure domain model with "refunded" status + refundable() rule + pure unit test.
		const orderDomainPath = join(workspace, "shop/domain/order.ts");
		writeFileSync(
			orderDomainPath,
			`${readFileSync(orderDomainPath, "utf8").replace(
				'export type OrderStatus = "placed" | "cancelled";',
				'export type OrderStatus = "placed" | "cancelled" | "refunded";',
			)}
/** Only a placed order can be refunded. */
export function refundable(order: Order): Outcome<Order, "notRefundable"> {
	return order.status === "placed"
		? ok(order)
		: fail("notRefundable", "Only placed orders can be refunded");
}
`,
		);
		const orderTestPath = join(workspace, "shop/domain/order.test.ts");
		writeFileSync(
			orderTestPath,
			`${readFileSync(orderTestPath, "utf8").replace(
				"validateLines,",
				"refundable,\n\tvalidateLines,",
			)}
it("allows refunding placed orders only", () => {
	const placed = {
		id: "o1",
		customerEmail: "a@example.com",
		status: "placed" as const,
		totalCents: 100,
		createdAt: "2026-01-01T00:00:00Z",
		lines: [],
	};
	expect(refundable(placed).ok).toBe(true);
	expect(refundable({ ...placed, status: "cancelled" })).toMatchObject({
		ok: false,
		kind: "notRefundable",
	});
});
`,
		);

		// 2. Extend ShopEvent on the Notifications port.
		const portPath = join(
			workspace,
			"shop/ports/notifications/notifications.port.ts",
		);
		writeFileSync(
			portPath,
			readFileSync(portPath, "utf8").replace(
				'| { readonly kind: "orderCancelled"; readonly orderId: string };',
				'| { readonly kind: "orderCancelled"; readonly orderId: string }\n\t| { readonly kind: "orderRefunded"; readonly orderId: string; readonly reason: string };',
			),
		);

		// 3. Declare idempotent upfront `shop.refundOrder` with `unimplemented()` and array errors.
		mkdirSync(join(workspace, "shop/features/refundOrder"), {
			recursive: true,
		});
		const refundApiPath = join(
			workspace,
			"shop/features/refundOrder/refundOrder.api.ts",
		);
		writeFileSync(
			refundApiPath,
			`import { command, type, unimplemented } from "telos/api";
import type { Order } from "~shop/domain/order.ts";

/** Refund a placed order once and emit orderRefunded atomically. */
export const refundOrder = command(
	{
		input: type<{ refundId: string; orderId: string; reason: string }>(),
		output: type<Order>(),
		idempotency: { key: "refundId" },
		errors: ["idempotencyConflict", "orderNotFound", "notRefundable"],
	},
	unimplemented("refund workflow"),
);
`,
		);

		// Register refundOrder and enable pureDomain on shop.
		const shopModPath = join(workspace, "shop/module.ts");
		writeFileSync(
			shopModPath,
			readFileSync(shopModPath, "utf8").replace(
				'name: "shop"',
				'name: "shop",\n\tpureDomain: true,',
			),
		);

		// 4. Write behavioral acceptance test using recordingPort<Notifier>().
		const behaviorTestPath = join(
			workspace,
			"shop/testing/refund.behavior.test.ts",
		);
		writeFileSync(
			behaviorTestPath,
			`import { failureOf } from "telos/api";
import { provide, recordingPort, useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { notifications, type Notifier } from "~shop/ports/notifications/notifications.port.ts";
import { product } from "~shop/testing/support.ts";
import { shop } from "~telos/clients";

const notifier = recordingPort<Notifier>();
const app = useTestApp({ overrides: [provide(notifications, notifier.port)] });

it("refunds a placed order idempotently and announces orderRefunded", async () => {
	notifier.clear();
	const widget = await product("widget", 5, 250);
	const order = await shop.placeOrder({
		checkoutId: crypto.randomUUID(),
		customerEmail: "buyer@example.com",
		lines: [{ productId: widget.id, quantity: 2 }],
	});
	const refundId = crypto.randomUUID();
	const refunded = await shop.refundOrder({
		refundId,
		orderId: order.id,
		reason: "damaged",
	});
	expect(refunded.status).toBe("refunded");
	// Idempotent replay with same refundId & payload returns the same result:
	const replay = await shop.refundOrder({
		refundId,
		orderId: order.id,
		reason: "damaged",
	});
	expect(replay).toEqual(refunded);
	// Reusing refundId with different payload fails with idempotencyConflict:
	const conflictErr = await shop
		.refundOrder({ refundId, orderId: order.id, reason: "different" })
		.catch((e: unknown) => e);
	expect(failureOf(shop.refundOrder, conflictErr)?.code).toBe(
		"idempotencyConflict",
	);
	await app.jobs.drain();
	expect(notifier.callsTo("notify")).toContainEqual([
		{ kind: "orderRefunded", orderId: order.id, reason: "damaged" },
	]);
});
`,
		);

		// 5. Domain Agent validates design slice, web consumers, semantic diff, pure domain tests, and catalog guard!
		const checkDesignJson = execFileSync(
			"bun",
			[cliEntry, "check", "--design", "--web", "--json"],
			{ cwd: workspace, encoding: "utf8" },
		);
		const checkReport = JSON.parse(checkDesignJson) as {
			ok: boolean;
			behaviorTests: string[];
			endpoints: { address: string; implementation: string }[];
			webConsumers: { name: string; status: string }[];
		};
		expect(checkReport.ok).toBe(true);
		expect(checkReport.behaviorTests).toContain(
			"shop/testing/refund.behavior.test.ts",
		);
		expect(
			checkReport.endpoints.find((e) => e.address === "shop.refundOrder")
				?.implementation,
		).toBe("unimplemented");
		expect(checkReport.webConsumers[0]).toMatchObject({
			name: "Shop",
			status: "ok",
		});

		// Semantic diff surfaces domain & idempotent endpoint changes in the work queue!
		const diffJson = execFileSync(
			"bun",
			[cliEntry, "diff", "--against", "HEAD", "--domain", "--json"],
			{ cwd: workspace, encoding: "utf8" },
		);
		const diff = JSON.parse(diffJson) as {
			implementationQueue: string[];
		};
		expect(diff.implementationQueue).toContain("domain:OrderStatus");
		expect(diff.implementationQueue).toContain("domain:refundable");
		expect(diff.implementationQueue).toContain("shop.refundOrder");

		// Declarative idempotency validation: invalid key fails design check immediately!
		const savedRefundApi = readFileSync(refundApiPath, "utf8");
		writeFileSync(
			refundApiPath,
			savedRefundApi.replace('key: "refundId"', 'key: "missingField"'),
		);
		expect(() => compileDesign(workspace)).toThrow(
			/idempotency\.key "missingField" is not a request field/u,
		);
		writeFileSync(refundApiPath, savedRefundApi);

		// Programmatic catalog guard refuses incomplete design manifests!
		const designResult = compileDesign(workspace);
		expect(() => buildCatalog(workspace, designResult.manifest)).toThrow(
			/incomplete design.*shop\.refundOrder/u,
		);

		// Pure domain tests pass immediately during design!
		execFileSync("bun", [cliEntry, "test", "--design", "shop/domain/"], {
			cwd: workspace,
			encoding: "utf8",
		});

		// === PHASE 2: IMPLEMENTATION AGENT ===
		// 1. Update Drizzle schema enum for "refunded" and add refundIfPlaced to orders.repository.ts.
		const ordersSchemaPath = join(workspace, "shop/database/schema/orders.ts");
		writeFileSync(
			ordersSchemaPath,
			readFileSync(ordersSchemaPath, "utf8").replace(
				'enum: ["placed", "cancelled"]',
				'enum: ["placed", "cancelled", "refunded"]',
			),
		);
		const ordersRepoPath = join(
			workspace,
			"shop/database/repositories/orders.repository.ts",
		);
		writeFileSync(
			ordersRepoPath,
			readFileSync(ordersRepoPath, "utf8").replace(
				"cancelIfPlaced: async (id: string): Promise<Order | null> => {",
				`refundIfPlaced: async (id: string): Promise<Order | null> => {
			const [row] = await db
				.update(orders)
				.set({ status: "refunded" })
				.where(and(eq(orders.id, id), eq(orders.status, "placed")))
				.returning();
			if (!row) return null;
			const lines = await db
				.select()
				.from(orderLines)
				.where(eq(orderLines.orderId, id));
			return {
				...toOrderSummary(row),
				lines: lines.map(({ productId, quantity, unitPriceCents }) => ({
					productId,
					quantity,
					unitPriceCents,
				})),
			};
		},
		cancelIfPlaced: async (id: string): Promise<Order | null> => {`,
			),
		);

		// 2. Implement refundOrder using currentIdempotency() and expose over HTTP!
		writeFileSync(
			refundApiPath,
			`import { command, currentIdempotency, fail, ok, type } from "telos/api";
import { orderRepository } from "~shop/database/repositories/orders.repository.ts";
import { db } from "~shop/database/db.ts";
import type { Order } from "~shop/domain/order.ts";
import { shop } from "~telos/clients";

/** Refund a placed order once and emit orderRefunded atomically. */
export const refundOrder = command(
	{
		http: { method: "POST", path: "/orders/:orderId/refund" },
		input: type<{ refundId: string; orderId: string; reason: string }>(),
		output: type<Order>(),
		idempotency: { key: "refundId" },
		errors: {
			idempotencyConflict: 409,
			orderNotFound: 404,
			notRefundable: 409,
		},
	},
	async (input) =>
		db.unitOfWork(currentIdempotency(), async () => {
			const order = await orderRepository.refundIfPlaced(input.orderId);
			if (!order) {
				return (await orderRepository.find(input.orderId))
					? fail("notRefundable")
					: fail("orderNotFound");
			}
			await shop.announceOrder.enqueue({
				event: {
					kind: "orderRefunded",
					orderId: order.id,
					reason: input.reason,
				},
			});
			return ok<Order>(order);
		}),
);
`,
		);

		// 3. Full compile + CLI check pass, idempotency contract is recorded, and behavioral acceptance test passes against PGlite!
		const fullManifest = compileApplication(workspace);
		const compiledRefund = fullManifest.apis.find(
			(ep) => ep.address === "shop.refundOrder",
		);
		expect(compiledRefund?.idempotency).toEqual({
			key: "refundId",
			operation: "shop.refundOrder",
		});

		const checkFull = execFileSync("bun", [cliEntry, "check"], {
			cwd: workspace,
			encoding: "utf8",
		});
		expect(checkFull).toContain("shop: ok");

		writeFileSync(
			join(workspace, "vitest.config.mjs"),
			'export default { test: { reporters: ["json"], outputFile: "vitest-result.json" } };',
		);
		execFileSync(
			"bun",
			[cliEntry, "test", "shop/testing/refund.behavior.test.ts"],
			{ cwd: workspace, encoding: "utf8" },
		);
		const report = JSON.parse(
			readFileSync(join(workspace, "vitest-result.json"), "utf8"),
		) as { testResults: { name: string; status: string }[] };
		expect(report.testResults).toEqual([
			expect.objectContaining({
				name: join(workspace, "shop/testing/refund.behavior.test.ts"),
				status: "passed",
			}),
		]);
	}, 90_000);
});
