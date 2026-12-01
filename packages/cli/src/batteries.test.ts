import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("delivers one email for a scheduled transactional event across subscriber retry", () => {
	const parent = resolve(import.meta.dirname, "../fixtures");
	mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, "batteries-"));
	const bin = resolve(import.meta.dirname, "bin/telos.ts");
	const run = (...args: string[]) => {
		const result = spawnSync("bun", args, {
			cwd: root,
			encoding: "utf8",
			timeout: 60_000,
		});
		if (result.error) throw result.error;
		expect(result.status, result.stderr || result.stdout).toBe(0);
		return result.stdout;
	};

	try {
		mkdirSync(join(root, "node_modules"));
		symlinkSync(
			resolve(import.meta.dirname, "../../telos/node_modules/drizzle-orm"),
			join(root, "node_modules/drizzle-orm"),
			"dir",
		);
		writeFileSync(
			join(root, "tsconfig.json"),
			JSON.stringify({ extends: "../../../../tsconfig.base.json" }),
		);
		const example = resolve(import.meta.dirname, "../../../examples/batteries");
		mkdirSync(join(root, "media"));
		for (const file of [
			"telos.app.ts",
			"recipes.ts",
			"media/module.ts",
			"stress.ts",
		])
			writeFileSync(join(root, file), readFileSync(join(example, file)));
		run(bin, "db", "make-migration", "initial");
		run(bin, "db", "check");
		const catalog = JSON.parse(run(bin, "catalog", "--json"));
		expect(catalog.mailers).toMatchObject([
			{ name: "Reports", senderEnv: "MAIL_FROM" },
		]);
		expect(catalog.modules).toMatchObject([
			{ name: "media", fileCollections: ["Covers"] },
			{
				name: "reports",
				schedules: [{ id: "reports.hourly", everyMs: 3_600_000 }],
				topics: [{ name: "ReportUpdated", database: "Reports" }],
				subscriptions: [
					{ name: "Audit", topic: "ReportUpdated" },
					{ name: "Notify", topic: "ReportUpdated" },
				],
				mailers: ["Reports"],
				rateLimits: ["Quota"],
				locks: ["Lease"],
			},
		]);
		run(bin, "build");
		const built = (name: string) =>
			readFileSync(join(root, ".telos", "build", name), "utf8");
		expect(JSON.parse(built("manifest.json")).databases).toHaveLength(3);
		const migration = built("databases/Reports/migrations/0000_initial.sql");
		for (const table of [
			"records",
			"telos_events",
			"telos_event_deliveries",
			"telos_outbox",
			"telos_email_submissions",
		])
			expect(migration).toContain(`CREATE TABLE "${table}"`);
		expect(
			built("databases/TelosJobs/migrations/0001_schedules.sql"),
		).toContain("telos_schedule_occurrences");
		expect(
			built("databases/TelosCoordination/migrations/0000_coordination.sql"),
		).toContain("telos_locks");

		run("recipes.ts");
		symlinkSync(
			resolve(import.meta.dirname, "../../telos/node_modules"),
			join(root, ".telos/build/node_modules"),
			"dir",
		);
		if (process.env.TELOS_STRESS_POSTGRES_URL) run("stress.ts");
		run(
			"--eval",
			`
import assert from "node:assert/strict";
import { migrateDeployed } from "telos/internal/deployed";
const databases = {};
for (const name of ["Reports", "TelosJobs", "TelosCoordination"]) {
	const url = "pglite://" + process.cwd() + "/deployed-" + name;
	await migrateDeployed({ url, migrations: ".telos/build/databases/" + name + "/migrations" });
	databases[name] = { url };
}
process.env.TELOS_BINDINGS = JSON.stringify({
	databases, secrets: { ResendKey: "unused" }, jobsWorker: false, emailMode: "local",
});
globalThis.fetch = async () => { throw new Error("Local email must use its inbox"); };
process.env.TELOS_FILE_DIRECTORY = process.cwd() + "/deployed-files";
const { app } = await import("./.telos/build/runtimes/reports/index.js");
try {
	const { covers } = await import("./media/module.ts");
	const { channel } = await import("node:diagnostics_channel");
	const spans=[];
	channel("telos.trace.span").subscribe(span=>spans.push(span));
	const coversForTenant = await covers.use({ orgId: "acme" });
	const { uploadId, uploadRequest } = await coversForTenant.beginUpload({ filename: "cover.png", contentType: "image/png" });
	const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l4sAAAAASUVORK5CYII=", "base64");
	const upload = await app.fetch(new Request(new URL(uploadRequest.url, "http://app.local"), {
		method: uploadRequest.method, headers: uploadRequest.headers, body: bytes,
	}));
	assert.equal(upload.status, 204);
	assert.equal((await coversForTenant.completeUpload(uploadId)).status, "ready");
	const preview = await coversForTenant.temporaryUrl(uploadId);
	const download = await app.fetch(new Request(new URL(preview.url, "http://app.local")));
	assert.equal(download.status, 200);
	assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
	for (const [response,operation,method] of [[upload,"upload","put"],[download,"download","read"]]) {
		const traceId=response.headers.get("X-Telos-Trace-Id");
		const request=spans.find(span=>span.traceId===traceId && span.kind==="file.request");
		assert.equal(request.target,operation);
		assert.equal(request.attributes.collection,"Covers");
		assert.ok(spans.some(span=>span.parentSpanId===request.spanId && span.target===method));
	}
	const captured=JSON.stringify(spans);
	for(const secret of [uploadId,"cover.png",uploadRequest.url,preview.url,bytes.toString("base64")]) assert.ok(!captured.includes(secret));
	const prepared = await app.control({ action: "invoke", operation: "reports.prepare" });
	assert.equal(prepared.ok, true, JSON.stringify(prepared));
	assert.deepEqual(prepared.value, { allowed: true, limited: true, held: true, renewed: true, released: true });
	const previousHour = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
	const backfill = await app.control({
		action: "schedules.backfill", schedule: "reports.hourly",
		from: previousHour, to: previousHour + 1,
	});
	assert.equal(backfill.ok, true, JSON.stringify(backfill));
	assert.equal(backfill.value.length, 1);
	assert.equal(await app.jobs.drain({ tickSchedules: false }), 1);
	assert.equal(await app.events.drain(), 2);
	assert.equal(await app.jobs.drain({ tickSchedules: false }), 1);
	const [event] = await app.events.list();
	assert.deepEqual((await app.events.inspect(event.id)).payload, { count: 1 });
	const refused = await app.control({action:"invoke",operation:"reports.update",input:{reportId:1}});
	assert.equal(refused.ok,false);
	const history = await app.control({action:"audit.list",log:"ReportHistory",module:"reports",subject:"report:1"});
	assert.equal(history.ok,true,JSON.stringify(history));
	assert.equal(history.value.length,1);
	assert.equal(history.value[0].operation,"reports.update");
	const emailJob=(await app.jobs.list()).find(job=>job.operation==="telos.email.Reports");
	assert.equal(emailJob.traceparent.split("-")[1],history.value[0].traceId);
	assert.deepEqual(history.value[0].facts,{count:1});
	assert.equal((await app.events.inspect(event.id)).traceparent.split("-")[1],history.value[0].traceId);
	const delivered = await app.control({ action: "invoke", operation: "reports.deliveryStatus" });
	assert.equal(delivered.ok, true, JSON.stringify(delivered));
	assert.equal(delivered.value.state, "providerAccepted");
	assert.equal(delivered.value.attempts, 1);
	assert.equal((await app.jobs.list()).filter(({ status }) => status === "succeeded").length, 2);
} finally {
	await app.dispose();
}
`,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 180_000);
