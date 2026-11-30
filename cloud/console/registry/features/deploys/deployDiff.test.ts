import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import type { CatalogChange } from "~registry/domain/diff.ts";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import {
	call,
	catalogOf,
	receiptOf,
	SESSION_KEY,
} from "~registry/testing/support.ts";
import { migrateWorkspace } from "../workspace/migrations.ts";
import type { Deploy } from "./runs.ts";

const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: SESSION_KEY },
	ports: { Host: host },
});

type Diff = {
	before: { id: string } | null;
	after: { id: string };
	complete: boolean;
	changes: CatalogChange[];
};

it("serves the catalogs the CLI recorded on the host", async () => {
	await host.records.putCatalog("shop", "fp-1", catalogOf());
	const got = await call<{ catalog: { fingerprint: string } }>(
		app,
		"GET",
		"/projects/shop/catalogs/fp-1",
	);
	expect(got.body.catalog.fingerprint).toBe("fp-1");
	expect((await call(app, "GET", "/projects/shop/catalogs/nope")).status).toBe(
		404,
	);
});

it("diffs each deploy's catalog against the previous deploy's", async () => {
	await host.records.putCatalog("shop", "fp-1", catalogOf());
	await host.records.putCatalog(
		"shop",
		"fp-2",
		catalogOf({
			fingerprint: "fp-2",
			routes: [
				{ method: "GET", path: "/orders", address: "shop.listOrders" },
				{ method: "POST", path: "/orders", address: "shop.createOrder" },
			],
		}),
	);
	await putStoredReceipt(host.records, "shop", receiptOf());
	await putStoredReceipt(
		host.records,
		"shop",
		receiptOf({
			deployedAt: "2026-09-02T10:00:00.000Z",
			catalogFingerprint: "fp-2",
		}),
	);
	await migrateWorkspace();
	const deploys = await call<{ deploys: Deploy[] }>(
		app,
		"GET",
		"/projects/shop/deploys?environment=dev",
	);
	expect(deploys.body.deploys.map((d) => d.id)).toEqual([
		"2026-09-02T10:00:00.000Z",
		"2026-09-01T10:00:00.000Z",
	]);
	const second = await call<Diff>(
		app,
		"GET",
		"/projects/shop/environments/dev/deploys/2026-09-02T10:00:00.000Z/diff",
	);
	expect(second.body.before?.id).toBe("2026-09-01T10:00:00.000Z");
	expect(second.body.complete).toBe(true);
	expect(second.body.changes.length).toBeGreaterThan(0);
	const first = await call<Diff>(
		app,
		"GET",
		"/projects/shop/environments/dev/deploys/2026-09-01T10:00:00.000Z/diff",
	);
	expect(first.body.before).toBeNull();
	expect(first.body.complete).toBe(true);
	expect(
		(
			await call(
				app,
				"GET",
				"/projects/shop/environments/dev/deploys/nope/diff",
			)
		).status,
	).toBe(404);
});

it("displays legacy catalog queries as readers without rewriting the stored catalog", async () => {
	const original = catalogOf();
	const legacy = {
		...original,
		modules: original.modules.map(({ readers, ...module }) => ({
			...module,
			queries: readers,
		})),
	};
	await host.records.putCatalog("shop", "legacy", legacy);
	const got = await call<{
		catalog: {
			fingerprint: string;
			modules: { readers: string[]; queries?: string[] }[];
		};
	}>(app, "GET", "/projects/shop/catalogs/legacy");
	expect(got.body.catalog.fingerprint).toBe(original.fingerprint);
	expect(got.body.catalog.modules[0]?.readers).toEqual(["ListOrders"]);
	expect(got.body.catalog.modules[0]).not.toHaveProperty("queries");
	expect(await host.records.getCatalog("shop", "legacy")).toEqual(legacy);
});
