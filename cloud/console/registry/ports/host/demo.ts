import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	type ApplicationModel,
	buildCatalog,
	buildModel,
	generate,
	type StoryboardReport,
} from "@telos/compiler";
import {
	ACTIVE_PROJECT,
	CONSOLE_RECORDS_PROJECT,
	CONSOLE_STORES,
	type ConfigDocument,
	type DeploymentReceipt,
	decodePreviewRecord,
	type Host,
	type ManagedInstance,
	PROJECTS,
	REQUIREMENTS_STAGE,
	WORKER_PROTOCOL,
	writeConnection,
} from "telos/platform";
import { putStoredReceipt, type withFixtures } from "telos/platform/fixtures";

type FixtureHost = ReturnType<typeof withFixtures>;

import {
	deploymentSettingsRevision,
	documentRevision,
} from "~registry/features/config/settings.ts";
import { FakeGitHub } from "~registry/ports/github/github.fake.ts";
import type {
	PullRequest,
	PullRequestFile,
} from "~registry/ports/github/github.port.ts";
import { memoryHost } from "./host.memory.ts";

const REPO = "acme/shop";
const DIR = "examples/shop";
const MAIN_SHA = "a1b2c3d4e5f60001";

export const DEMO_PULL_REQUEST: PullRequest = {
	number: 42,
	title: "Add checkout idempotency & tighten order validation",
	url: "https://github.com/acme/shop/pull/42",
	state: "open",
	draft: false,
	sha: "f6e5d4c3b2a10042",
	branch: "feat/order-idempotency",
	base: "main",
	fork: false,
};

const PR_43: PullRequest = {
	number: 43,
	title: "Guard stock adjustments against zero-delta writes",
	url: "https://github.com/acme/shop/pull/43",
	state: "open",
	draft: false,
	sha: "f6e5d4c3b2a10043",
	branch: "fix/zero-delta-stock-guard",
	base: "main",
	fork: false,
};

const PR_44: PullRequest = {
	number: 44,
	title: "Cap maximum line quantity & enforce in restock",
	url: "https://github.com/acme/shop/pull/44",
	state: "open",
	draft: false,
	sha: "f6e5d4c3b2a10044",
	branch: "feat/max-quantity-cap",
	base: "main",
	fork: false,
};

const PR_45: PullRequest = {
	number: 45,
	title: "Add currency column to orders & filter sales summary",
	url: "https://github.com/acme/shop/pull/45",
	state: "open",
	draft: false,
	sha: "f6e5d4c3b2a10045",
	branch: "feat/order-currency-reports",
	base: "main",
	fork: false,
};

const PR_46: PullRequest = {
	number: 46,
	title: "Attach correlationId to Notifications port & announceOrder",
	url: "https://github.com/acme/shop/pull/46",
	state: "open",
	draft: false,
	sha: "f6e5d4c3b2a10046",
	branch: "feat/notification-correlation-id",
	base: "main",
	fork: false,
};

const PR_47: PullRequest = {
	number: 47,
	title: "Add loyalty module with Loyalty database & reward webhook",
	url: "https://github.com/acme/shop/pull/47",
	state: "open",
	draft: false,
	sha: "f6e5d4c3b2a10047",
	branch: "feat/loyalty-module",
	base: "main",
	fork: false,
};

const PR_48: PullRequest = {
	number: 48,
	title: "Add audit module with unbound AuditLog database",
	url: "https://github.com/acme/shop/pull/48",
	state: "open",
	draft: false,
	sha: "f6e5d4c3b2a10048",
	branch: "feat/audit-log-module",
	base: "main",
	fork: false,
};

const DEMO_PULL_REQUESTS: readonly PullRequest[] = [
	DEMO_PULL_REQUEST,
	PR_43,
	PR_44,
	PR_45,
	PR_46,
	PR_47,
	PR_48,
];

const DEMO_PULL_FILES: Readonly<Record<number, readonly PullRequestFile[]>> = {
	42: [
		{
			filename: `${DIR}/shop/domain/order.ts`,
			status: "modified",
			additions: 1,
			deletions: 1,
		},
		{
			filename: `${DIR}/shop/features/placeOrder/placeOrder.schema.ts`,
			status: "modified",
			additions: 1,
			deletions: 1,
		},
		{
			filename: `${DIR}/shop/features/placeOrder/placeOrder.handler.ts`,
			status: "modified",
			additions: 7,
			deletions: 1,
		},
		{
			filename: `${DIR}/shop/database/repositories/orders.repository.ts`,
			status: "modified",
			additions: 1,
			deletions: 1,
		},
		{
			filename: `${DIR}/web/src/CheckoutForm.tsx`,
			status: "modified",
			additions: 14,
			deletions: 3,
		},
	],
	43: [
		{
			filename: `${DIR}/shop/database/repositories/products.repository.ts`,
			status: "modified",
			additions: 4,
			deletions: 1,
		},
		{
			filename: `${DIR}/shop/features/restock/restock.test.ts`,
			status: "modified",
			additions: 18,
			deletions: 0,
		},
	],
	44: [
		{
			filename: `${DIR}/shop/domain/product.ts`,
			status: "modified",
			additions: 3,
			deletions: 2,
		},
		{
			filename: `${DIR}/shop/features/restock/restock.schema.ts`,
			status: "modified",
			additions: 1,
			deletions: 1,
		},
		{
			filename: `${DIR}/shop/features/restock/restock.handler.ts`,
			status: "modified",
			additions: 2,
			deletions: 1,
		},
	],
	45: [
		{
			filename: `${DIR}/shop/database/shop.database.ts`,
			status: "modified",
			additions: 1,
			deletions: 0,
		},
		{
			filename: `${DIR}/shop/database/migrations/0004_order_currency.sql`,
			status: "added",
			additions: 4,
			deletions: 0,
		},
		{
			filename: `${DIR}/shop/features/listOrders/listOrders.api.ts`,
			status: "modified",
			additions: 4,
			deletions: 2,
		},
		{
			filename: `${DIR}/reports/features/salesSummary/salesSummary.api.ts`,
			status: "modified",
			additions: 6,
			deletions: 3,
		},
	],
	46: [
		{
			filename: `${DIR}/shop/ports/notifications/notifications.port.ts`,
			status: "modified",
			additions: 1,
			deletions: 1,
		},
		{
			filename: `${DIR}/shop/features/announceOrder/announceOrder.api.ts`,
			status: "modified",
			additions: 3,
			deletions: 2,
		},
		{
			filename: `${DIR}/shop/ports/notifications/notifications.webhook.ts`,
			status: "modified",
			additions: 5,
			deletions: 2,
		},
	],
	47: [
		{
			filename: `${DIR}/loyalty/module.ts`,
			status: "added",
			additions: 6,
			deletions: 0,
		},
		{
			filename: `${DIR}/loyalty/database/loyalty.database.ts`,
			status: "added",
			additions: 11,
			deletions: 0,
		},
		{
			filename: `${DIR}/loyalty/database/migrations/0000_loyalty_points.sql`,
			status: "added",
			additions: 7,
			deletions: 0,
		},
		{
			filename: `${DIR}/loyalty/database/repositories/loyaltyAccounts.repository.ts`,
			status: "added",
			additions: 34,
			deletions: 0,
		},
		{
			filename: `${DIR}/loyalty/domain/points.ts`,
			status: "added",
			additions: 9,
			deletions: 0,
		},
		{
			filename: `${DIR}/loyalty/ports/loyaltyWebhook/loyaltyWebhook.port.ts`,
			status: "added",
			additions: 14,
			deletions: 0,
		},
		{
			filename: `${DIR}/loyalty/features/grantPoints/grantPoints.api.ts`,
			status: "added",
			additions: 22,
			deletions: 0,
		},
		{
			filename: `${DIR}/loyalty/features/getBalance/getBalance.api.ts`,
			status: "added",
			additions: 14,
			deletions: 0,
		},
		{
			filename: `${DIR}/shop/features/placeOrder/placeOrder.handler.ts`,
			status: "modified",
			additions: 5,
			deletions: 0,
		},
	],
	48: [
		{
			filename: `${DIR}/audit/module.ts`,
			status: "added",
			additions: 5,
			deletions: 0,
		},
		{
			filename: `${DIR}/audit/database/audit.database.ts`,
			status: "added",
			additions: 9,
			deletions: 0,
		},
		{
			filename: `${DIR}/audit/database/migrations/0000_audit_events.sql`,
			status: "added",
			additions: 8,
			deletions: 0,
		},
		{
			filename: `${DIR}/audit/database/repositories/auditEvents.repository.ts`,
			status: "added",
			additions: 22,
			deletions: 0,
		},
		{
			filename: `${DIR}/audit/features/listEvents/listEvents.api.ts`,
			status: "added",
			additions: 14,
			deletions: 0,
		},
	],
};

/** Local-only demo mode: never activates when a real AWS console host is configured. */
export function isLocalDemoMode(): boolean {
	return (
		process.env.TELOS_CONSOLE_DEMO === "1" && !process.env.TELOS_CONSOLE_HOST
	);
}

/** Construct the `main` (production) baseline model before any demo PR changes. */
function makeBaselineModel(current: ApplicationModel): ApplicationModel {
	return {
		...current,
		modules: current.modules.map((mod) => ({
			...mod,
			endpoints: mod.endpoints.map((ep) => {
				if (ep.address === "shop.placeOrder") {
					const baseHandlerSource = ep.handlerSource?.replace(
						/db\.unitOfWork\(\s*\{\s*idempotency:\s*\{[\s\S]*?\},\s*\},\s*/u,
						"db.unitOfWork(\n    ",
					);
					const { idempotency: _droppedIdem, ...epWithoutIdem } = ep;
					return {
						...epWithoutIdem,
						description: "Reserve stock and record an order.",
						...(ep.handlerHash ? { handlerHash: "base-handler" } : {}),
						...(baseHandlerSource ? { handlerSource: baseHandlerSource } : {}),
						...(ep.inputSchemaSource
							? {
									inputSchemaSource: ep.inputSchemaSource.replace(
										".max(254)",
										".max(320)",
									),
								}
							: {}),
					};
				}
				return ep;
			}),
		})),
		domain: current.domain.map((sym) => {
			if (sym.name !== "validateLines") return sym;
			const baseBodySource = sym.bodySource?.replace(
				'fail("emptyOrder", "An order needs at least one line")',
				'fail("emptyOrder")',
			);
			return {
				...sym,
				bodyHash: "base-rule",
				...(baseBodySource ? { bodySource: baseBodySource } : {}),
			};
		}),
		...(current.infrastructure
			? {
					infrastructure: current.infrastructure.map((item) => {
						if (item.kind !== "repository" || item.name !== "Orders") {
							return item;
						}
						const baseMethods = item.methods?.map((m) =>
							m.name === "cancelIfPlaced"
								? {
										...m,
										source: m.source.replace(
											'.where(and(eq(orders.id, id), eq(orders.status, "placed")))',
											".where(eq(orders.id, id))",
										),
									}
								: m,
						);
						const baseBodySource = item.bodySource?.replace(
							'.where(and(eq(orders.id, id), eq(orders.status, "placed")))',
							".where(eq(orders.id, id))",
						);
						return {
							...item,
							bodyHash: "base-repo",
							...(baseBodySource ? { bodySource: baseBodySource } : {}),
							...(baseMethods ? { methods: baseMethods } : {}),
						};
					}),
				}
			: {}),
	};
}

/** PR #43: Pure shared repository edit (`Products.adjustStock`, 3 callers, 0 use cases edited). */
function makePr43Model(base: ApplicationModel): ApplicationModel {
	return {
		...base,
		...(base.infrastructure
			? {
					infrastructure: base.infrastructure.map((item) => {
						if (item.kind !== "repository" || item.name !== "Products")
							return item;
						const guardClause =
							".where(and(eq(products.id, id), sql`" + "$" + "{delta} <> 0`))";
						const nextMethods = item.methods?.map((m) =>
							m.name === "adjustStock"
								? {
										...m,
										source: m.source.replace(
											".where(eq(products.id, id))",
											guardClause,
										),
									}
								: m,
						);
						const nextBodySource = item.bodySource?.replace(
							".where(eq(products.id, id))",
							guardClause,
						);
						return {
							...item,
							bodyHash: "pr43-products-repo",
							...(nextBodySource ? { bodySource: nextBodySource } : {}),
							...(nextMethods ? { methods: nextMethods } : {}),
						};
					}),
				}
			: {}),
	};
}

/** PR #44: Shared L1 Domain rule (`validateQuantity`, 2 callers) + partial caller update (`shop.restock` edited, `shop.placeOrder` unedited). */
function makePr44Model(base: ApplicationModel): ApplicationModel {
	return {
		...base,
		domain: base.domain.map((sym) => {
			if (sym.name !== "validateQuantity") return sym;
			const nextBody = sym.bodySource?.replace(
				"Number.isInteger(quantity) && quantity > 0",
				"Number.isInteger(quantity) && quantity > 0 && quantity <= 10_000",
			);
			return {
				...sym,
				bodyHash: "pr44-validate-quantity",
				...(nextBody ? { bodySource: nextBody } : {}),
			};
		}),
		modules: base.modules.map((mod) => ({
			...mod,
			endpoints: mod.endpoints.map((ep) => {
				if (ep.address !== "shop.restock") return ep;
				const nextSchema = ep.inputSchemaSource?.replace(
					"quantity: z.number()",
					"quantity: z.number().int().positive().max(10_000)",
				);
				const nextHandler = ep.handlerSource?.replace(
					'if (!adjusted.value) return fail("productNotFound");',
					'if (!adjusted.value) return fail("productNotFound", "Unknown product id");',
				);
				return {
					...ep,
					handlerHash: "pr44-restock-handler",
					...(nextSchema ? { inputSchemaSource: nextSchema } : {}),
					...(nextHandler ? { handlerSource: nextHandler } : {}),
				};
			}),
		})),
	};
}

/** PR #45: DB migration (`Shop` 0004) + cross-module endpoint chain (`shop.listOrders` -> `reports.salesSummary` -> unedited `reports.recordSalesSnapshot`). */
function makePr45Model(base: ApplicationModel): ApplicationModel {
	const migName = "0004_order_currency.sql";
	const migSql = [
		"ALTER TABLE orders",
		"  ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD';",
		"CREATE INDEX idx_orders_currency_status ON orders (currency, status);",
	].join("\n");

	return {
		...base,
		...(base.infrastructure
			? {
					infrastructure: base.infrastructure.map((item) => {
						if (item.kind !== "database" || item.name !== "Shop") return item;
						return {
							...item,
							migrations: [...(item.migrations ?? []), migName],
							migrationSources: [
								...(item.migrationSources ?? []),
								{ name: migName, sql: migSql },
							],
						};
					}),
				}
			: {}),
		modules: base.modules.map((mod) => ({
			...mod,
			endpoints: mod.endpoints.map((ep) => {
				if (ep.address === "shop.listOrders") {
					const nextHandler = (ep.handlerSource ?? "").replace(
						"readonly status?: OrderStatus;",
						"readonly status?: OrderStatus;\n\treadonly currency?: string;",
					);
					return {
						...ep,
						inputType:
							"{ readonly status?: OrderStatus; readonly currency?: string }",
						handlerHash: "pr45-list-orders",
						...(nextHandler ? { handlerSource: nextHandler } : {}),
					};
				}
				if (ep.address === "reports.salesSummary") {
					const nextHandler = (ep.handlerSource ?? "")
						.replace(
							"async (): Promise<{",
							"async (input: { readonly currency?: string } = {}): Promise<{",
						)
						.replace(
							"await shop.listOrders({})",
							"await shop.listOrders({ currency: input.currency })",
						);
					return {
						...ep,
						inputType: "{ readonly currency?: string }",
						handlerHash: "pr45-sales-summary",
						...(nextHandler ? { handlerSource: nextHandler } : {}),
					};
				}
				return ep;
			}),
		})),
	};
}

/** PR #46: L3 Boundary port contract (`Notifications`) + background job (`shop.announceOrder`, enqueued by `placeOrder` & `cancelOrder`). */
function makePr46Model(base: ApplicationModel): ApplicationModel {
	return {
		...base,
		modules: base.modules.map((mod) => ({
			...mod,
			ports: mod.ports.map((p) => {
				if (p.name !== "Notifications") return p;
				return {
					...p,
					methods: p.methods.map((m) =>
						m.name === "notify"
							? {
									...m,
									signature:
										"notify(event: ShopEvent, correlationId: string): Promise<void>",
								}
							: m,
					),
				};
			}),
			endpoints: mod.endpoints.map((ep) => {
				if (ep.address !== "shop.announceOrder") return ep;
				const nextHandler = (ep.handlerSource ?? "")
					.replace(
						"async (input: { readonly event: ShopEvent }) => {",
						"async (input: { readonly event: ShopEvent; readonly correlationId: string }) => {",
					)
					.replace(
						"await notifications.notify(input.event);",
						"await notifications.notify(input.event, input.correlationId);",
					);
				return {
					...ep,
					inputType:
						"{ readonly event: ShopEvent; readonly correlationId: string }",
					handlerHash: "pr46-announce-order",
					...(nextHandler ? { handlerSource: nextHandler } : {}),
				};
			}),
		})),
	};
}

type StoryStep = StoryboardReport["scenarios"][number]["steps"][number];

function stripStepsUnder(
	steps: readonly StoryStep[],
	parentTarget: string,
	dropTarget: string,
	dropMethod: string,
	insideParent = false,
): StoryStep[] {
	const out: StoryStep[] = [];
	for (const step of steps) {
		const isParent = insideParent || step.target === parentTarget;
		if (
			insideParent &&
			step.kind === "repository" &&
			step.target === dropTarget &&
			step.method === dropMethod
		) {
			continue;
		}
		out.push({
			...step,
			children: stripStepsUnder(
				step.children,
				parentTarget,
				dropTarget,
				dropMethod,
				isParent,
			),
		});
	}
	return out;
}

function makePr43Storyboard(base: StoryboardReport): StoryboardReport {
	// Keep `placeOrder` regression-proven, make `cancelOrder` miss `Products.adjustStock` (so it flags Unproven!),
	// and add a fresh passing scenario proving the zero-delta guard via `shop.restock`.
	const adjustedScenarios = base.scenarios.map((sc) => ({
		...sc,
		steps: stripStepsUnder(
			sc.steps,
			"shop.cancelOrder",
			"Products",
			"adjustStock",
		),
	}));
	return {
		...base,
		scenarios: [
			...adjustedScenarios,
			{
				file: "shop/features/restock/restock.test.ts",
				name: "skips stock write when Products.adjustStock receives a zero-delta guard",
				status: "passed",
				durationMs: 2.8,
				steps: [
					{
						id: 901,
						kind: "command",
						target: "shop.restock",
						status: "ok",
						durationMs: 2.1,
						input: { adjustmentId: "adj-zero-1", id: "prod-1", quantity: 5 },
						output: { id: "prod-1", stock: 10 },
						children: [
							{
								id: 902,
								kind: "transaction",
								target: "Shop",
								status: "committed",
								durationMs: 1.8,
								meta: { idempotencyKey: "adj-zero-1" },
								children: [
									{
										id: 903,
										kind: "repository",
										target: "Products",
										method: "adjustStock",
										status: "ok",
										durationMs: 0.7,
										input: ["prod-1", 5],
										output: { ok: true, value: { id: "prod-1", stock: 10 } },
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
}

function makePr44Storyboard(base: StoryboardReport): StoryboardReport {
	return {
		...base,
		scenarios: [
			...base.scenarios,
			{
				file: "shop/features/restock/restock.test.ts",
				name: "rejects restock quantities above the 10,000 cap before updating stock",
				status: "passed",
				durationMs: 1.6,
				steps: [
					{
						id: 920,
						kind: "command",
						target: "shop.restock",
						status: "rejected",
						durationMs: 1.2,
						input: {
							adjustmentId: "adj-cap-1",
							id: "prod-1",
							quantity: 25_000,
						},
						error: {
							code: "invalidQuantity",
							message: "Quantity must be between 1 and 10,000",
						},
						children: [],
					},
				],
			},
		],
	};
}

function makePr45Storyboard(base: StoryboardReport): StoryboardReport {
	return {
		...base,
		scenarios: [
			...base.scenarios,
			{
				file: "reports/features/salesSummary/salesSummary.test.ts",
				name: "filters orders and sales summary totals by currency",
				status: "passed",
				durationMs: 4.3,
				steps: [
					{
						id: 940,
						kind: "query",
						target: "reports.salesSummary",
						status: "ok",
						durationMs: 3.9,
						input: { currency: "USD" },
						output: { placedOrders: 2, cancelledOrders: 0, revenueCents: 1500 },
						children: [
							{
								id: 941,
								kind: "query",
								target: "shop.listOrders",
								status: "ok",
								durationMs: 2.4,
								input: { currency: "USD" },
								output: { orders: [{ id: "ord-1", totalCents: 1500 }] },
								children: [],
							},
						],
					},
				],
			},
		],
	};
}

function makePr46Storyboard(base: StoryboardReport): StoryboardReport {
	// Drop 1 baseline scenario (triggering the "removed test" warning) and fail the announceOrder trace!
	const remaining = base.scenarios.filter(
		(s) => !s.name.toLowerCase().includes("unknown products"),
	);
	return {
		...base,
		scenarios: [
			...remaining,
			{
				file: "shop/features/announceOrder/announceOrder.test.ts",
				name: "forwards correlationId to Notifications.notify when announcing an order",
				status: "failed",
				durationMs: 3.1,
				steps: [
					{
						id: 960,
						kind: "job",
						target: "shop.announceOrder",
						status: "failed",
						durationMs: 2.7,
						input: {
							event: { kind: "orderPlaced", orderId: "ord-9", totalCents: 500 },
							correlationId: "",
						},
						error: {
							code: "missingCorrelationId",
							message: "WebhookNotifier requires a non-empty correlationId",
						},
						children: [
							{
								id: 961,
								kind: "port",
								target: "Notifications",
								method: "notify",
								status: "failed",
								durationMs: 1.9,
								input: { orderId: "ord-9", correlationId: "" },
								error: {
									code: "missingCorrelationId",
									message: "Expected correlationId string",
								},
								children: [],
							},
						],
					},
				],
			},
		],
	};
}

/** PR #47: Brand-new `loyalty` module + `Loyalty` database + `LoyaltyWebhookSecret` + cross-module enqueue from `shop.placeOrder`. */
function makePr47Catalog(
	base: ReturnType<typeof buildCatalog>,
	fp: string,
): ReturnType<typeof buildCatalog> {
	return {
		...base,
		fingerprint: fp,
		modules: [
			{
				name: "loyalty",
				endpoints: [
					{
						name: "getBalance",
						address: "loyalty.getBalance",
						mode: "query",
						fingerprint: "pr47-loyalty-get-balance",
						http: { method: "GET", path: "/loyalty/:email" },
					},
					{
						name: "grantPoints",
						address: "loyalty.grantPoints",
						mode: "command",
						background: { mode: "required", maxAttempts: 5 },
						fingerprint: "pr47-loyalty-grant-points",
					},
				],
				databases: ["Loyalty"],
				ports: ["LoyaltyWebhook"],
				repositories: ["LoyaltyAccounts"],
				readers: [],
				secrets: ["LoyaltyWebhookSecret"],
			},
			...base.modules,
		],
		databases: [
			{
				name: "Loyalty",
				module: "loyalty",
				migrations: ["0000_loyalty_points.sql"],
				fingerprint: "pr47-loyalty-db",
			},
			...base.databases,
		],
		ports: [{ name: "LoyaltyWebhook", module: "loyalty" }, ...base.ports],
		secrets: [...base.secrets, "LoyaltyWebhookSecret"],
		routes: [
			{ method: "GET", path: "/loyalty/:email", address: "loyalty.getBalance" },
			...base.routes,
		],
		layout: {
			kind: "monolith",
			runtimes: [
				{ name: "application", modules: ["loyalty", "reports", "shop"] },
			],
		},
	};
}

function makePr47Model(base: ApplicationModel): ApplicationModel {
	const loyaltySql = [
		"CREATE TABLE loyalty_accounts (",
		"  customer_email TEXT PRIMARY KEY,",
		"  points INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0),",
		"  updated_at TIMESTAMPTZ NOT NULL",
		");",
	].join("\n");

	const grantHandler = [
		"export const grantPoints = api(",
		'  { mode: "command", background: { mode: "required", maxAttempts: 5 } },',
		"  async (input: { readonly customerEmail: string; readonly totalCents: number }) => {",
		"    const earned = pointsForOrder(input.totalCents);",
		"    if (earned === 0) return { points: 0 };",
		"    const balance = await loyaltyAccounts.credit(input.customerEmail, earned);",
		"    await loyaltyWebhook.notifyReward(input.customerEmail, balance);",
		"    return { points: balance };",
		"  },",
		");",
	].join("\n");

	const balanceHandler = [
		"export const getBalance = api(",
		'  { mode: "query", expose: true, method: "GET", path: "/loyalty/:email" },',
		"  async (input: { readonly email: string }) => {",
		"    const points = await loyaltyAccounts.balanceByEmail(input.email);",
		"    return { email: input.email, points };",
		"  },",
		");",
	].join("\n");

	const creditExpr =
		"sql`" + "$" + "{loyaltyAccounts.points} + " + "$" + "{delta}`";
	const creditSource = [
		"credit: async (email: string, delta: number): Promise<number> => {",
		"  const [row] = await loyaltyDb",
		"    .insert(loyaltyAccounts)",
		"    .values({ customerEmail: email, points: delta, updatedAt: clock.iso() })",
		"    .onConflictDoUpdate({",
		"      target: loyaltyAccounts.customerEmail,",
		`      set: { points: ${creditExpr}, updatedAt: clock.iso() },`,
		"    })",
		"    .returning();",
		"  return row?.points ?? delta;",
		"},",
	].join("\n");

	const balanceSource = [
		"balanceByEmail: async (email: string): Promise<number> => {",
		"  const [row] = await loyaltyDb",
		"    .select()",
		"    .from(loyaltyAccounts)",
		"    .where(eq(loyaltyAccounts.customerEmail, email));",
		"  return row?.points ?? 0;",
		"},",
	].join("\n");

	return {
		...base,
		modules: [
			...base.modules.map((mod) => ({
				...mod,
				endpoints: mod.endpoints.map((ep) => {
					if (ep.address !== "shop.placeOrder") return ep;
					const nextHandler = (ep.handlerSource ?? "").replace(
						"await shop.announceOrder.enqueue({",
						"await loyalty.grantPoints.enqueue({ customerEmail: input.customerEmail, totalCents: order.totalCents });\n\t\t\tawait shop.announceOrder.enqueue({",
					);
					return {
						...ep,
						handlerHash: "pr47-place-order",
						...(nextHandler ? { handlerSource: nextHandler } : {}),
						observedFlows: {
							...(ep.observedFlows ?? {
								calls: [],
								enqueues: [],
								ports: [],
								unitOfWork: [],
							}),
							enqueues: [
								...(ep.observedFlows?.enqueues ?? []),
								"loyalty.grantPoints",
							],
						},
					};
				}),
			})),
			{
				name: "loyalty",
				file: "loyalty/module.ts",
				dependsOn: [],
				observedDependencies: [],
				ports: [
					{
						name: "LoyaltyWebhook",
						interfaceType: "LoyaltyWebhookNotifier",
						file: "loyalty/ports/loyaltyWebhook/loyaltyWebhook.port.ts",
						line: 9,
						declaration: "defined",
						implementation: "ok",
						methods: [
							{
								name: "notifyReward",
								signature:
									"notifyReward(email: string, points: number): Promise<void>",
							},
						],
					},
				],
				endpoints: [
					{
						name: "grantPoints",
						address: "loyalty.grantPoints",
						mode: "command",
						expose: false,
						file: "loyalty/features/grantPoints/grantPoints.api.ts",
						line: 1,
						declaration: "defined",
						implementation: "ok",
						inputType:
							"{ readonly customerEmail: string; readonly totalCents: number }",
						outputType: "{ readonly points: number }",
						errors: [],
						background: { mode: "required", maxAttempts: 5 },
						handlerHash: "pr47-grant-points",
						handlerFile: "loyalty/features/grantPoints/grantPoints.api.ts",
						handlerLine: 1,
						handlerSource: grantHandler,
						observedFlows: {
							calls: [],
							enqueues: [],
							ports: ["LoyaltyWebhook"],
							unitOfWork: [],
							domainSymbols: ["pointsForOrder"],
							repositories: ["LoyaltyAccounts"],
							repositoryMethods: ["LoyaltyAccounts.credit"],
						},
					},
					{
						name: "getBalance",
						address: "loyalty.getBalance",
						mode: "query",
						expose: true,
						http: { method: "GET", path: "/loyalty/:email" },
						file: "loyalty/features/getBalance/getBalance.api.ts",
						line: 1,
						declaration: "defined",
						implementation: "ok",
						inputType: "{ readonly email: string }",
						outputType: "{ readonly email: string; readonly points: number }",
						errors: [],
						handlerHash: "pr47-get-balance",
						handlerFile: "loyalty/features/getBalance/getBalance.api.ts",
						handlerLine: 1,
						handlerSource: balanceHandler,
						observedFlows: {
							calls: [],
							enqueues: [],
							ports: [],
							unitOfWork: [],
							repositories: ["LoyaltyAccounts"],
							repositoryMethods: ["LoyaltyAccounts.balanceByEmail"],
						},
					},
				],
			},
		],
		domain: [
			...base.domain,
			{
				name: "pointsForOrder",
				kind: "function",
				module: "loyalty",
				file: "loyalty/domain/points.ts",
				line: 1,
				definition: "function pointsForOrder(totalCents: number): number",
				bodyHash: "pr47-points-for-order",
				bodySource: [
					"export function pointsForOrder(totalCents: number): number {",
					"  return Math.max(0, Math.floor(totalCents / 100));",
					"}",
				].join("\n"),
			},
		],
		infrastructure: [
			...(base.infrastructure ?? []),
			{
				kind: "database",
				name: "Loyalty",
				module: "loyalty",
				file: "loyalty/database/loyalty.database.ts",
				migrations: ["0000_loyalty_points.sql"],
				migrationSources: [
					{ name: "0000_loyalty_points.sql", sql: loyaltySql },
				],
			},
			{
				kind: "repository",
				name: "LoyaltyAccounts",
				module: "loyalty",
				file: "loyalty/database/repositories/loyaltyAccounts.repository.ts",
				bodyHash: "pr47-loyalty-repo",
				bodySource: `${creditSource}\n\n${balanceSource}`,
				methods: [
					{ name: "credit", line: 12, source: creditSource },
					{ name: "balanceByEmail", line: 24, source: balanceSource },
				],
			},
		],
	};
}

function makePr47Storyboard(base: StoryboardReport): StoryboardReport {
	return {
		...base,
		scenarios: [
			...base.scenarios,
			{
				file: "loyalty/features/grantPoints/grantPoints.test.ts",
				name: "grants loyalty points when an order is placed and returns the updated balance",
				status: "passed",
				durationMs: 6.2,
				steps: [
					{
						id: 980,
						kind: "command",
						target: "shop.placeOrder",
						status: "ok",
						durationMs: 3.1,
						input: {
							checkoutId: "chk-loyalty-1",
							customerEmail: "vip@example.com",
							lines: [{ productId: "prod-1", quantity: 3 }],
						},
						output: { id: "ord-77", status: "placed", totalCents: 1500 },
						children: [
							{
								id: 981,
								kind: "transaction",
								target: "Shop",
								status: "committed",
								durationMs: 2.7,
								children: [
									{
										id: 982,
										kind: "enqueue",
										target: "loyalty.grantPoints",
										status: "ok",
										durationMs: 0,
										meta: { via: "outbox" },
										input: {
											customerEmail: "vip@example.com",
											totalCents: 1500,
										},
										children: [],
									},
								],
							},
						],
					},
					{
						id: 983,
						kind: "job",
						target: "loyalty.grantPoints",
						status: "ok",
						durationMs: 1.9,
						input: { customerEmail: "vip@example.com", totalCents: 1500 },
						output: { points: 15 },
						children: [
							{
								id: 984,
								kind: "repository",
								target: "LoyaltyAccounts",
								method: "credit",
								status: "ok",
								durationMs: 0.9,
								input: ["vip@example.com", 15],
								output: 15,
								children: [],
							},
							{
								id: 985,
								kind: "port",
								target: "LoyaltyWebhook",
								method: "notifyReward",
								status: "ok",
								durationMs: 0.4,
								input: ["vip@example.com", 15],
								children: [],
							},
						],
					},
					{
						id: 986,
						kind: "query",
						target: "loyalty.getBalance",
						status: "ok",
						durationMs: 0.9,
						input: { email: "vip@example.com" },
						output: { email: "vip@example.com", points: 15 },
						children: [
							{
								id: 987,
								kind: "repository",
								target: "LoyaltyAccounts",
								method: "balanceByEmail",
								status: "ok",
								durationMs: 0.5,
								input: ["vip@example.com"],
								output: 15,
								children: [],
							},
						],
					},
				],
			},
		],
	};
}

/** PR #45 catalog: adds `0004_order_currency.sql` to existing `Shop` database. */
function makePr45Catalog(
	base: ReturnType<typeof buildCatalog>,
	fp: string,
): ReturnType<typeof buildCatalog> {
	return {
		...base,
		fingerprint: fp,
		databases: base.databases.map((db) =>
			db.name === "Shop"
				? {
						...db,
						migrations: [...db.migrations, "0004_order_currency.sql"],
						fingerprint: "pr45-shop-db",
					}
				: db,
		),
	};
}

/** PR #48: Brand-new `audit` module with an UNBOUND `AuditLog` database (tests inline binding setup from the PR). */
function makePr48Catalog(
	base: ReturnType<typeof buildCatalog>,
	fp: string,
): ReturnType<typeof buildCatalog> {
	return {
		...base,
		fingerprint: fp,
		modules: [
			{
				name: "audit",
				endpoints: [
					{
						name: "listEvents",
						address: "audit.listEvents",
						mode: "query",
						fingerprint: "pr48-audit-list-events",
						http: { method: "GET", path: "/audit/events" },
					},
				],
				databases: ["AuditLog"],
				ports: [],
				repositories: ["AuditEvents"],
				readers: [],
				secrets: [],
			},
			...base.modules,
		],
		databases: [
			{
				name: "AuditLog",
				module: "audit",
				migrations: ["0000_audit_events.sql"],
				fingerprint: "pr48-audit-db",
			},
			...base.databases,
		],
		routes: [
			{ method: "GET", path: "/audit/events", address: "audit.listEvents" },
			...base.routes,
		],
		layout: {
			kind: "monolith",
			runtimes: [
				{ name: "application", modules: ["audit", "reports", "shop"] },
			],
		},
	};
}

function makePr48Model(base: ApplicationModel): ApplicationModel {
	const auditSql = [
		'CREATE TABLE "audit_events" (',
		'  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,',
		'  "actor" text NOT NULL,',
		'  "action" text NOT NULL,',
		'  "entity_id" text NOT NULL,',
		'  "recorded_at" timestamp with time zone NOT NULL',
		");",
		'CREATE INDEX "idx_audit_events_entity" ON "audit_events" ("entity_id", "recorded_at");',
	].join("\n");

	const listHandler = [
		"export const listEvents = api(",
		'  { mode: "query", expose: true, method: "GET", path: "/audit/events" },',
		"  async (input: { readonly entityId?: string }) => ({",
		"    events: await auditEvents.recent(input.entityId),",
		"  }),",
		");",
	].join("\n");

	const recentSource = [
		"recent: async (entityId?: string) => {",
		"  return auditDb",
		"    .select()",
		"    .from(auditEvents)",
		"    .where(entityId ? eq(auditEvents.entityId, entityId) : undefined)",
		"    .limit(50);",
		"},",
	].join("\n");

	return {
		...base,
		modules: [
			...base.modules,
			{
				name: "audit",
				file: "audit/module.ts",
				dependsOn: [],
				observedDependencies: [],
				ports: [],
				endpoints: [
					{
						name: "listEvents",
						address: "audit.listEvents",
						mode: "query",
						expose: true,
						http: { method: "GET", path: "/audit/events" },
						file: "audit/features/listEvents/listEvents.api.ts",
						line: 1,
						declaration: "defined",
						implementation: "ok",
						inputType: "{ readonly entityId?: string }",
						outputType: "{ readonly events: readonly AuditEvent[] }",
						errors: [],
						handlerHash: "pr48-list-events",
						handlerFile: "audit/features/listEvents/listEvents.api.ts",
						handlerLine: 1,
						handlerSource: listHandler,
						observedFlows: {
							calls: [],
							enqueues: [],
							ports: [],
							unitOfWork: [],
							repositories: ["AuditEvents"],
							repositoryMethods: ["AuditEvents.recent"],
						},
					},
				],
			},
		],
		infrastructure: [
			...(base.infrastructure ?? []),
			{
				kind: "database",
				name: "AuditLog",
				module: "audit",
				file: "audit/database/audit.database.ts",
				migrations: ["0000_audit_events.sql"],
				migrationSources: [{ name: "0000_audit_events.sql", sql: auditSql }],
			},
			{
				kind: "repository",
				name: "AuditEvents",
				module: "audit",
				file: "audit/database/repositories/auditEvents.repository.ts",
				bodyHash: "pr48-audit-repo",
				bodySource: recentSource,
				methods: [{ name: "recent", line: 10, source: recentSource }],
			},
		],
	};
}

function makePr48Storyboard(base: StoryboardReport): StoryboardReport {
	return {
		...base,
		scenarios: [
			...base.scenarios,
			{
				file: "audit/features/listEvents/listEvents.test.ts",
				name: "lists recent audit events filtered by entityId",
				status: "passed",
				durationMs: 2.3,
				steps: [
					{
						id: 990,
						kind: "query",
						target: "audit.listEvents",
						status: "ok",
						durationMs: 1.9,
						input: { entityId: "ord-1" },
						output: { events: [{ id: "evt-1", action: "order.placed" }] },
						children: [
							{
								id: 991,
								kind: "repository",
								target: "AuditEvents",
								method: "recent",
								status: "ok",
								durationMs: 1.1,
								input: ["ord-1"],
								output: [{ id: "evt-1", action: "order.placed" }],
								children: [],
							},
						],
					},
				],
			},
		],
	};
}

function fallbackStoryboard(): StoryboardReport {
	return {
		version: 1,
		application: "shop",
		generatedAt: "2026-09-01T10:00:00.000Z",
		scenarios: [
			{
				file: "shop/features/placeOrder/placeOrder.test.ts",
				name: "rolls back the checkout claim with stock changes so the same request can succeed later",
				status: "passed",
				durationMs: 11.4,
				steps: [
					{
						id: 1,
						kind: "command",
						target: "shop.createProduct",
						status: "ok",
						durationMs: 0.7,
						input: { sku: "apple", name: "Apple", priceCents: 100, stock: 1 },
						output: { id: "prod-1", sku: "apple", stock: 1 },
						children: [],
					},
					{
						id: 2,
						kind: "command",
						target: "shop.placeOrder",
						status: "rejected",
						durationMs: 1.4,
						input: {
							checkoutId: "chk-42",
							customerEmail: "a@example.com",
							lines: [{ productId: "prod-1", quantity: 2 }],
						},
						error: {
							code: "insufficientStock",
							message: "Not enough stock for prod-1",
						},
						children: [
							{
								id: 3,
								kind: "transaction",
								target: "Shop",
								status: "rolled_back",
								durationMs: 1.1,
								meta: { idempotencyKey: "chk-42" },
								error: { code: "insufficientStock" },
								children: [],
							},
						],
					},
					{
						id: 4,
						kind: "command",
						target: "shop.restock",
						status: "ok",
						durationMs: 1.8,
						input: { adjustmentId: "adj-1", id: "prod-1", quantity: 1 },
						output: { id: "prod-1", stock: 2 },
						children: [
							{
								id: 5,
								kind: "transaction",
								target: "Shop",
								status: "committed",
								durationMs: 1.5,
								meta: { idempotencyKey: "adj-1" },
								children: [],
							},
						],
					},
					{
						id: 6,
						kind: "command",
						target: "shop.placeOrder",
						status: "ok",
						durationMs: 3.4,
						input: {
							checkoutId: "chk-42",
							customerEmail: "a@example.com",
							lines: [{ productId: "prod-1", quantity: 2 }],
						},
						output: { id: "ord-1", status: "placed", totalCents: 200 },
						children: [
							{
								id: 7,
								kind: "transaction",
								target: "Shop",
								status: "committed",
								durationMs: 3.1,
								meta: { idempotencyKey: "chk-42" },
								children: [
									{
										id: 8,
										kind: "enqueue",
										target: "shop.announceOrder",
										status: "ok",
										durationMs: 0,
										meta: { via: "outbox" },
										input: {
											event: {
												kind: "orderPlaced",
												orderId: "ord-1",
												totalCents: 200,
											},
										},
										children: [],
									},
								],
							},
						],
					},
					{
						id: 9,
						kind: "job",
						target: "shop.announceOrder",
						status: "ok",
						durationMs: 0.4,
						input: {
							event: {
								kind: "orderPlaced",
								orderId: "ord-1",
								totalCents: 200,
							},
						},
						children: [
							{
								id: 10,
								kind: "port",
								target: "Notifications",
								method: "notify",
								status: "ok",
								durationMs: 0.2,
								input: {
									kind: "orderPlaced",
									orderId: "ord-1",
									totalCents: 200,
								},
								children: [],
							},
						],
					},
				],
			},
		],
	};
}

function loadShopArtifacts(): {
	readonly catalog: ReturnType<typeof buildCatalog>;
	readonly baseModel: ApplicationModel;
	readonly pr42Model: ApplicationModel;
	readonly storyboard: StoryboardReport;
} {
	const shopRoot = resolve(import.meta.dirname, "../../../../../examples/shop");
	const { manifest } = generate(shopRoot);
	const catalog = buildCatalog(shopRoot, manifest);
	const pr42Model = buildModel(shopRoot);
	const baseModel = makeBaselineModel(pr42Model);
	const storyboardPath = resolve(shopRoot, ".telos/test/storyboard.json");
	let storyboard = fallbackStoryboard();
	if (existsSync(storyboardPath)) {
		try {
			const parsed = JSON.parse(
				readFileSync(storyboardPath, "utf8"),
			) as StoryboardReport;
			if (parsed.scenarios.length > 0) storyboard = parsed;
		} catch {
			// Fall back to built-in sample storyboard.
		}
	}
	return { catalog, baseModel, pr42Model, storyboard };
}

/** Preload an in-memory host with `examples/shop` (production + 5 demo PRs exercising distinct dependency shapes). */
export async function demoHost(): Promise<Host> {
	return populateDemoHost(memoryHost());
}

/** Populate any Host (in-memory or Postgres) with the `examples/shop` demo dataset. */
export async function populateDemoHost(host: FixtureHost): Promise<Host> {
	const { catalog, baseModel, pr42Model, storyboard } = loadShopArtifacts();
	const fpPrefix = catalog.fingerprint.slice(0, 12);
	const baseFp = `${fpPrefix}-base`;

	const config: ConfigDocument = {
		version: 5,
		environments: {
			production: {
				branch: "main",
				deploy: "manual",
				provider: { aws: { region: "us-east-1" } },
				previews: { ttl: "7d", max: 8 },
			},
		},
	};

	// 1. Seed GitHub App connection so PR pages work cleanly in local demo mode.
	await writeConnection(host, {
		id: "github",
		provider: "github",
		status: "connected",
		label: "GitHub (Demo)",
		createdAt: "2026-09-01T08:00:00.000Z",
		credential: {
			type: "github-app",
			app: {
				id: 1001,
				slug: "telos-demo",
				htmlUrl: "https://github.com/apps/telos-demo",
				clientId: "demo-client",
				clientSecret: "demo-secret",
				webhookSecret: "demo-webhook",
				pem: "demo-pem",
				owner: "acme",
			},
			installation: {
				id: 77,
				account: "acme",
				at: "2026-09-01T08:05:00.000Z",
			},
		},
	});

	// 1b. Seed connected Neon provider so `Add database` works in local demo mode.
	await writeConnection(host, {
		id: "neon",
		provider: "neon",
		status: "verified",
		label: "Neon (Demo)",
		createdAt: "2026-09-01T08:06:00.000Z",
		credential: {
			type: "api-key",
			value: "demo-neon-api-key",
		},
	});

	// 2. Seed `shop` project record & environment config.
	await host.secrets.set(
		CONSOLE_RECORDS_PROJECT,
		PROJECTS.stage,
		PROJECTS.name,
		JSON.stringify([
			{
				name: "shop",
				repository: REPO,
				directory: DIR,
				createdAt: "2026-09-01T08:10:00.000Z",
				lifecycle: ACTIVE_PROJECT,
			},
		]),
	);
	await host.records.putConfig("shop", config);

	// 3. Seed ready databases (Shop & Reports) & production secrets.
	await host.secrets.set(
		"shop",
		"production",
		"ShopWebhookUrl",
		"https://hooks.demo.telos.dev/shop",
	);
	for (const dbName of ["Shop", "Reports"] as const) {
		const instance: ManagedInstance = {
			kind: "database",
			name: dbName,
			owner: { kind: "environment", name: "production" },
			provider: { neon: { region: "aws-us-east-1" } },
			status: "ready",
			generation: "g1",
			source: "telos",
			createdAt: "2026-09-01T09:00:00.000Z",
			updatedAt: "2026-09-01T09:00:00.000Z",
		};
		await host.records.putResource("shop", instance);
	}

	// 4. Seed baseline catalog, model, and storyboard (`main`).
	const baseCatalog = { ...catalog, fingerprint: baseFp };
	const baseStoryboard: StoryboardReport = {
		...storyboard,
		scenarios: storyboard.scenarios.filter(
			(s) => !s.name.toLowerCase().includes("checkout claim"),
		),
	};
	await host.records.putCatalog("shop", baseFp, baseCatalog);
	await host.records.putModel?.("shop", baseFp, baseModel);
	await host.records.putStoryboard?.("shop", baseFp, baseStoryboard);

	const seedInspection = async (
		sha: string,
		cat: ReturnType<typeof buildCatalog>,
	) => {
		const source = { project: "shop", repository: REPO, directory: DIR, sha };
		const id = createHash("sha256")
			.update(JSON.stringify(source))
			.digest("hex");
		await host.secrets.set(
			CONSOLE_RECORDS_PROJECT,
			"inspections",
			id,
			JSON.stringify({
				id,
				attempt: "demo",
				source,
				status: "succeeded",
				createdAt: "2026-09-01T09:30:00.000Z",
				finishedAt: "2026-09-01T09:31:00.000Z",
			}),
		);
		await host.secrets.set(
			"shop",
			REQUIREMENTS_STAGE,
			id,
			JSON.stringify({
				sha,
				catalog: {
					...cat,
					layout: cat.layout ?? {
						kind: "monolith",
						runtimes: [{ name: "application", modules: ["reports", "shop"] }],
					},
				},
				protocol: WORKER_PROTOCOL,
			}),
		);
	};
	await seedInspection(MAIN_SHA, baseCatalog);

	// 5. Seed deployed receipt for `production` (baseline).
	const prodTarget = { kind: "environment", name: "production" } as const;
	const prodReceipt: DeploymentReceipt = {
		version: 1,
		application: "shop",
		stage: "production",
		target: prodTarget,
		provider: "aws",
		deployedAt: "2026-09-01T10:00:00.000Z",
		catalogFingerprint: baseFp,
		commit: MAIN_SHA,
		documentRevision: documentRevision(config),
		settingsRevision: deploymentSettingsRevision(config, prodTarget),
		runtimes: [
			{
				name: "application",
				sha256: "demo-prod",
				url: "https://shop-api.demo.telos.dev",
				provider: "aws",
			},
		],
		databases: [
			{
				name: "Shop",
				applied: [
					"0000_initial.sql",
					"0001_business_requests.sql",
					"0002_framework_idempotency.sql",
					"0003_framework_outbox.sql",
				],
				provider: "neon",
				resource: "Shop",
				instance: { kind: "database", name: "Shop", owner: prodTarget },
				generation: "g1",
			},
			{
				name: "Reports",
				applied: ["0000_initial.sql"],
				provider: "neon",
				resource: "Reports",
				instance: { kind: "database", name: "Reports", owner: prodTarget },
				generation: "g1",
			},
		],
		webApps: [
			{
				name: "Shop",
				url: "https://shop.demo.telos.dev",
				provider: "aws",
			},
		],
		details: { region: "us-east-1" },
		providers: [
			{
				name: "neon",
				main: false,
				kinds: ["database"],
				requiredSecrets: ["NeonApiKey"],
			},
			{
				name: "aws",
				main: true,
				kinds: ["runtime", "webApp"],
				requiredSecrets: [],
			},
		],
	};
	await putStoredReceipt(host.records, "shop", prodReceipt);

	// 6. Seed all 6 demo PRs (#42-#47) with distinct dependency & infrastructure shapes!
	const prSpecs: readonly {
		readonly pr: PullRequest;
		readonly fp: string;
		readonly catalog?: ReturnType<typeof buildCatalog>;
		readonly model: ApplicationModel;
		readonly storyboard: StoryboardReport;
		readonly extraShopMigrations?: readonly string[];
		readonly newDatabases?: readonly {
			readonly name: string;
			readonly migrations: readonly string[];
		}[];
	}[] = [
		{
			pr: DEMO_PULL_REQUEST,
			fp: catalog.fingerprint,
			model: pr42Model,
			storyboard,
		},
		{
			pr: PR_43,
			fp: `${fpPrefix}-pr43`,
			model: makePr43Model(baseModel),
			storyboard: makePr43Storyboard(baseStoryboard),
		},
		{
			pr: PR_44,
			fp: `${fpPrefix}-pr44`,
			model: makePr44Model(baseModel),
			storyboard: makePr44Storyboard(baseStoryboard),
		},
		{
			pr: PR_45,
			fp: `${fpPrefix}-pr45`,
			catalog: makePr45Catalog(catalog, `${fpPrefix}-pr45`),
			model: makePr45Model(baseModel),
			storyboard: makePr45Storyboard(baseStoryboard),
			extraShopMigrations: ["0004_order_currency.sql"],
		},
		{
			pr: PR_46,
			fp: `${fpPrefix}-pr46`,
			model: makePr46Model(baseModel),
			storyboard: makePr46Storyboard(baseStoryboard),
		},
		{
			pr: PR_47,
			fp: `${fpPrefix}-pr47`,
			catalog: makePr47Catalog(catalog, `${fpPrefix}-pr47`),
			model: makePr47Model(baseModel),
			storyboard: makePr47Storyboard(baseStoryboard),
			newDatabases: [
				{ name: "Loyalty", migrations: ["0000_loyalty_points.sql"] },
			],
		},
		{
			pr: PR_48,
			fp: `${fpPrefix}-pr48`,
			catalog: makePr48Catalog(catalog, `${fpPrefix}-pr48`),
			model: makePr48Model(baseModel),
			storyboard: makePr48Storyboard(baseStoryboard),
		},
	];

	const runs: unknown[] = [];

	for (const spec of prSpecs) {
		const {
			pr,
			fp,
			catalog: customCatalog,
			model,
			storyboard: prSb,
			extraShopMigrations,
			newDatabases,
		} = spec;
		const prCatalog = customCatalog ?? { ...catalog, fingerprint: fp };
		await host.records.putCatalog("shop", fp, prCatalog);
		await host.records.putModel?.("shop", fp, model);
		await host.records.putStoryboard?.("shop", fp, prSb);
		await seedInspection(pr.sha, prCatalog);

		const prTarget = {
			kind: "preview",
			name: `pr-${pr.number}`,
			environment: "production",
		} as const;
		const prSettingsRev = deploymentSettingsRevision(config, prTarget);
		const prDocRev = documentRevision(config);
		const runId = `demo-run-pr-${pr.number}`;

		for (const newDb of newDatabases ?? []) {
			await host.records.putResource("shop", {
				kind: "database",
				name: newDb.name,
				owner: prTarget,
				provider: { neon: { region: "aws-us-east-1" } },
				status: "ready",
				generation: "g1",
				source: "telos",
				createdAt: "2026-09-02T14:18:00.000Z",
				updatedAt: "2026-09-02T14:20:00.000Z",
			});
		}

		const prReceipt: DeploymentReceipt = {
			...prodReceipt,
			stage: prTarget.name,
			target: prTarget,
			runId,
			commit: pr.sha,
			deployedAt: `2026-09-02T14:${String(20 + (pr.number - 42)).padStart(2, "0")}:00.000Z`,
			catalogFingerprint: fp,
			documentRevision: prDocRev,
			settingsRevision: prSettingsRev,
			databases: [
				...prodReceipt.databases.map((db) =>
					db.name === "Shop" && extraShopMigrations
						? {
								...db,
								applied: [...(db.applied ?? []), ...extraShopMigrations],
							}
						: db,
				),
				...(newDatabases ?? []).map((newDb) => ({
					name: newDb.name,
					applied: [...newDb.migrations],
					provider: "neon",
					resource: newDb.name,
					instance: {
						kind: "database" as const,
						name: newDb.name,
						owner: prTarget,
					},
					generation: "g1",
				})),
			],
			runtimes: [
				{
					name: "application",
					sha256: `demo-pr-${pr.number}`,
					url: `https://pr-${pr.number}-api.demo.telos.dev`,
					provider: "aws",
				},
			],
			webApps: [
				{
					name: "Shop",
					url: `https://pr-${pr.number}.demo.telos.dev`,
					provider: "aws",
				},
			],
		};
		await putStoredReceipt(host.records, "shop", prReceipt);

		await host.records.putPreview(
			"shop",
			decodePreviewRecord({
				name: prTarget.name,
				environment: "production",
				origin: "pr",
				number: pr.number,
				source: { repository: REPO, directory: DIR },
				createdAt: "2026-09-02T14:15:00.000Z",
				deployedAt: prReceipt.deployedAt,
				expiresAt: "2026-12-31T00:00:00.000Z",
				resources: [
					...(newDatabases ?? []).map((newDb) => ({
						kind: "database" as const,
						name: newDb.name,
						use: "own" as const,
						data: "fresh" as const,
					})),
					{
						kind: "database",
						name: "Shop",
						use: "share",
						instance: { kind: "database", name: "Shop", owner: prodTarget },
					},
					{
						kind: "database",
						name: "Reports",
						use: "share",
						instance: { kind: "database", name: "Reports", owner: prodTarget },
					},
				],
			}),
		);

		runs.push({
			id: runId,
			status: "succeeded",
			createdAt: "2026-09-02T14:15:00.000Z",
			startedAt: "2026-09-02T14:16:00.000Z",
			finishedAt: prReceipt.deployedAt,
			buildId: `demo-build-${pr.number}`,
			trigger: {
				kind: "pull",
				number: pr.number,
				sha: pr.sha,
				revision: prSettingsRev,
				source: { repository: REPO, directory: DIR },
			},
			request: {
				project: "shop",
				action: "deploy",
				origin: "pr",
				target: prTarget,
				source: {
					repository: REPO,
					directory: DIR,
					sha: pr.sha,
					branch: pr.branch,
					number: pr.number,
				},
				config,
				settingsRevision: prSettingsRev,
			},
		});
	}

	await host.secrets.set(
		CONSOLE_RECORDS_PROJECT,
		CONSOLE_STORES.runs.stage,
		CONSOLE_STORES.runs.name,
		JSON.stringify(runs),
	);

	return host;
}

export function demoGitHub(): FakeGitHub {
	const gh = new FakeGitHub();
	gh.pulls[REPO] = DEMO_PULL_REQUESTS.map((pr) => ({ ...pr }));
	for (const pr of DEMO_PULL_REQUESTS) {
		gh.pullFiles[`${REPO}#${pr.number}`] = [
			...(DEMO_PULL_FILES[pr.number] ?? []),
		];
		gh.heads[`${REPO}:${pr.branch}`] = pr.sha;
	}
	gh.heads[`${REPO}:main`] = MAIN_SHA;
	return gh;
}
