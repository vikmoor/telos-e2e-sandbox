import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("generates event migrations and exposes topic operators through local and bundled entry points", () => {
	const parent = resolve(import.meta.dirname, "../fixtures");
	mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, "events-"));
	const bin = resolve(import.meta.dirname, "bin/telos.ts");
	const bun = (args: string[], input?: string) => {
		const result = spawnSync("bun", args, {
			cwd: root,
			input,
			encoding: "utf8",
			timeout: 30_000,
		});
		if (result.error) throw result.error;
		expect(result.status, result.stderr || result.stdout).toBe(0);
		return result.stdout;
	};
	const run = (args: string[], input?: string) => bun([bin, ...args], input);
	const value = (args: string[], input?: string) =>
		JSON.parse(run(args, input)).value;
	try {
		writeFileSync(
			join(root, "tsconfig.json"),
			JSON.stringify({ extends: "../../../../tsconfig.base.json" }),
		);
		writeFileSync(
			join(root, "telos.app.ts"),
			`
import { defineApplication } from "telos/app";
import { defineModule } from "telos/module";
import { command, fail, ok } from "telos/api";
import { database } from "telos/database";
import { topic, subscription } from "telos/events";
export const db = database("Orders", { migrations: "./migrations", events: true });
export const ordered = topic<{ order: number }>("Ordered", { database: db, retentionDays: 7 });
export const notify = subscription("Notify", { topic: ordered, maxAttempts: 2 }, async ({ payload }) => {
	if (payload.order < 0) throw new Error("notify failed");
});
export const audit = subscription("Audit", { topic: ordered }, async () => {});
export const submit = command({ errors: { refused: 422 } }, (input: { order: number }) =>
	db.unitOfWork(async () => {
		const event = await ordered.publish(input);
		if (input.order === 0) return fail("refused");
		return ok(event);
	})
);
const orders = defineModule({ discover: false, name: "orders", endpoints: { submit }, databases: [db], topics: [ordered] });
const notifications = defineModule({ discover: false, name: "notifications", endpoints: {}, subscriptions: [notify, audit] });
export default defineApplication({
	name: "example", modules: [orders, notifications],
	runtimes: { orders: [orders], notifications: [notifications] },
});
`,
		);
		run(["db", "make-migration", "events"]);
		run(["db", "check"]);
		const catalog = JSON.parse(run(["catalog", "--json"]));
		expect(catalog.modules).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: "orders",
					topics: [
						{
							name: "Ordered",
							database: "Orders",
							retentionDays: 7,
							payload: {
								kind: "object",
								properties: {
									order: { schema: { kind: "number" }, optional: false },
								},
							},
						},
					],
				}),
				expect.objectContaining({
					name: "notifications",
					subscriptions: [
						{ name: "Audit", topic: "Ordered", maxAttempts: 5 },
						{ name: "Notify", topic: "Ordered", maxAttempts: 2 },
					],
				}),
			]),
		);

		const { id } = value(
			["invoke", "orders.submit", "--input", "-"],
			'{"order":1}',
		);
		expect(value(["events", "list", "--topic", "Ordered"])).toEqual([
			expect.objectContaining({ id, topic: "Ordered" }),
		]);
		expect(value(["events", "deliveries", "Notify"])).toMatchObject([
			{
				eventId: id,
				subscription: "Notify",
				status: "pending",
				nextAttemptAt: expect.any(Number),
				lastError: null,
			},
		]);
		expect(value(["events", "drain", "Notify"])).toMatchObject({
			processed: 1,
			handlers: ["Notify"],
			queues: [],
		});
		expect(value(["events", "drain"])).toMatchObject({
			processed: 1,
			handlers: ["Audit", "Notify"],
		});
		expect(value(["events", "inspect", id])).toMatchObject({
			payload: { order: 1 },
			deliveries: expect.arrayContaining([
				expect.objectContaining({
					subscription: "Notify",
					status: "succeeded",
					maxAttempts: 2,
				}),
				expect.objectContaining({
					subscription: "Audit",
					status: "succeeded",
					maxAttempts: 5,
				}),
			]),
		});
		const replay = value(["events", "replay", id, "Audit"]);
		expect(replay).toMatchObject({
			eventId: id,
			subscription: "Audit",
			status: "pending",
		});
		expect(value(["events", "drain"])).toMatchObject({ processed: 1 });

		run(["build"]);
		const deployed = bun([
			"--eval",
			`
import { migrateDeployed } from "telos/internal/deployed";
const url = "pglite://" + process.cwd() + "/deployed";
await migrateDeployed({ url, migrations: ".telos/build/databases/Orders/migrations" });
process.env.TELOS_BINDINGS = JSON.stringify({ databases: { Orders: { url } }, secrets: {}, jobsWorker: false });
const { app } = await import("./.telos/build/runtimes/orders/index.js");
const result = await app.control({ action: "invoke", operation: "orders.submit", input: { order: 2 } });
if (!result.ok) throw new Error(JSON.stringify(result));
if (await app.events.drain() !== 0) throw new Error("Publisher ran remote subscriptions");
await app.dispose();
const { app: worker } = await import("./.telos/build/runtimes/notifications/index.js");
if (await worker.events.drain() !== 2) throw new Error("Worker did not deliver the subscriptions");
console.log(JSON.stringify(await worker.events.inspect(result.value.id)));
await worker.dispose();
`,
		]);
		expect(
			JSON.parse(deployed.trim().split("\n").at(-1) ?? "null"),
		).toMatchObject({
			payload: { order: 2 },
			deliveries: [
				expect.objectContaining({ status: "succeeded" }),
				expect.objectContaining({ status: "succeeded" }),
			],
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 120_000);
