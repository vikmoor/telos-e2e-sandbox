import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
	database,
	databaseResourceKey,
	relayOutboxes,
} from "../database/index.ts";
import { bindResource, resetResources } from "../internal/runtime/index.ts";
import { JOBS_RESOURCE } from "../internal/runtime/invoke.ts";
import { JobStore } from "../jobs/store.ts";
import { secret, secretResourceKey } from "../secret/index.ts";
import { fail } from "../support/index.ts";
import { type EmailReceipt, mailer, send } from "./index.ts";
import { bindMailers, emailInbox } from "./worker.ts";

const db = database("Invitations", {
	migrations: "./migrations",
	outbox: true,
});
const apiKey = secret("ResendKey");
const invitations = mailer("Invitations", {
	database: db,
	resend: { apiKey, senderEnv: "INVITATION_FROM" },
});
const message = {
	to: "invited@example.test",
	subject: "Invitation",
	text: "You're invited.",
};
const sender = "Invites <invite@example.test>";
const transport = vi.fn<typeof fetch>();
let client: PGlite;
let jobsClient: PGlite;
let now: number;

beforeAll(async () => {
	client = new PGlite();
	jobsClient = new PGlite();
	await client.exec(`
		CREATE TABLE invitations (id integer PRIMARY KEY);
		CREATE TABLE telos_outbox (
			id text PRIMARY KEY, operation text NOT NULL, input jsonb NOT NULL,
			submission_key text, fingerprint text NOT NULL, max_attempts integer NOT NULL, created_at bigint NOT NULL
		);
		CREATE TABLE telos_email_submissions (
			id text PRIMARY KEY, mailer text NOT NULL, submission_key text NOT NULL, message jsonb NOT NULL,
			transport text NOT NULL, sender text NOT NULL, state text NOT NULL, attempts integer NOT NULL DEFAULT 0,
			first_attempt_at bigint, provider_id text, error text, UNIQUE (mailer, submission_key)
		);
	`);
});
beforeEach(async () => {
	now = Date.parse("2026-01-01T00:00:00Z");
	transport
		.mockReset()
		.mockRejectedValue(new Error("unexpected hosted request"));
	resetResources();
	bindResource(databaseResourceKey(db.name), drizzle(client));
	bindResource(secretResourceKey(apiKey.name), "mock-key");
	await client.exec(
		"TRUNCATE invitations, telos_email_submissions, telos_outbox",
	);
	await new JobStore(jobsClient).initialize();
	await new JobStore(jobsClient).reset();
});
afterAll(async () => {
	resetResources();
	await Promise.all([client.close(), jobsClient.close()]);
});

function startWorker(mode: "local" | "resend", from = sender) {
	const handlers = bindMailers(
		[invitations],
		mode,
		{ INVITATION_FROM: from },
		transport,
		() => now,
	);
	const jobs = new JobStore(
		jobsClient,
		() => now,
		() => [],
		{},
		handlers,
	);
	jobs.relay = relayOutboxes;
	bindResource(JOBS_RESOURCE, jobs);
	return jobs;
}

it("commits one invitation email, returns a stable receipt, and rejects conflicting reuse", async () => {
	const jobs = startWorker("local");
	const handoff = vi
		.spyOn(jobs, "accept")
		.mockRejectedValueOnce(new Error("handoff interrupted"));
	const receipt = await db.unitOfWork(async () => {
		await db.execute(sql`INSERT INTO invitations VALUES (1)`);
		const receipt = await send(invitations, message, { key: "invitation:1" });
		expect(await invitations.send(message, { key: "invitation:1" })).toEqual(
			receipt,
		);
		expect(await jobs.list()).toEqual([]);
		return receipt;
	});
	expect(await jobs.list()).toEqual([]);
	handoff.mockRestore();
	expect(await invitations.status(receipt)).toMatchObject({
		state: "queued",
		attempts: 0,
		retry: { disposition: "awaitingRelay" },
	});
	expect(await invitations.send(message, { key: "invitation:1" })).toEqual(
		receipt,
	);
	await expect(
		db.unitOfWork(async () => {
			await db.execute(sql`INSERT INTO invitations VALUES (2)`);
			await invitations.send(
				{ ...message, subject: "Different" },
				{ key: "invitation:1" },
			);
		}),
	).rejects.toMatchObject({ code: "conflict" });
	expect(await jobs.drain()).toBe(1);
	expect(await jobs.drain()).toBe(0);
	expect(await invitations.status(receipt)).toMatchObject({
		state: "providerAccepted",
		attempts: 1,
	});
	expect(await emailInbox(invitations)).toEqual([
		{ ...message, from: sender, ...receipt },
	]);
	expect((await client.query("select id from invitations")).rows).toEqual([
		{ id: 1 },
	]);
	now += 1;
	expect(await jobs.prune(now)).toBe(1);
	expect(await invitations.send(message, { key: "invitation:1" })).toEqual(
		receipt,
	);
	expect(transport).not.toHaveBeenCalled();
});

it("discards email receipts and outbox entries on transaction and savepoint rollback", async () => {
	const jobs = startWorker("local");
	const rolledBack: EmailReceipt[] = [];
	const outcome = await db.unitOfWork(async () => {
		await db.execute(sql`INSERT INTO invitations VALUES (1)`);
		rolledBack.push(await invitations.send(message, { key: "invitation:1" }));
		return fail("cancelled");
	});
	expect(outcome).toMatchObject({ ok: false, kind: "cancelled" });
	await db.unitOfWork(async () => {
		await db
			.savepoint(async () => {
				rolledBack.push(
					await invitations.send(message, { key: "invitation:2" }),
				);
				throw new Error("cancelled");
			})
			.catch(() => {});
	});
	for (const receipt of rolledBack)
		expect(await invitations.status(receipt)).toBeNull();
	expect(await jobs.drain()).toBe(0);
	expect(await emailInbox(invitations)).toEqual([]);
	expect((await client.query("select id from invitations")).rows).toEqual([]);
	expect(await invitations.send(message, { key: "invitation:1" })).not.toEqual(
		rolledBack[0],
	);
});

it("recovers a lost Resend response after worker restart with the original key and payload", async () => {
	let jobs = startWorker("resend");
	const accepted = new Map<string, { id: string; body: RequestInit["body"] }>();
	transport.mockImplementation(async (url, request) => {
		expect(url).toBe("https://api.resend.com/emails");
		const headers = new Headers(request?.headers);
		expect(headers.get("authorization")).toBe("Bearer mock-key");
		const key = headers.get("Idempotency-Key") ?? "";
		expect(key).toBe(receipt.id);
		const previous = accepted.get(key);
		if (previous) {
			expect(previous.body).toEqual(request?.body);
			return Response.json({ id: previous.id });
		}
		expect(JSON.parse(String(request?.body))).toEqual({
			...message,
			to: [message.to],
			from: sender,
		});
		accepted.set(key, { id: "resend-id", body: request?.body });
		throw new Error("connection lost after acceptance");
	});
	const receipt = await invitations.send(message, { key: "invitation:1" });
	await jobs.drain();
	expect(await invitations.status(receipt)).toMatchObject({
		state: "uncertain",
		attempts: 1,
		retry: {
			disposition: "scheduled",
			nextAttemptAt: now + 1_000,
			deadline: now + 86_340_000,
		},
	});
	expect(await jobs.inspect(receipt.id)).toMatchObject({ status: "pending" });
	jobs = startWorker("resend", "Changed <elsewhere@example.test>");
	await jobs.drain({ includeDelayed: true });
	expect(await invitations.status(receipt)).toMatchObject({
		state: "providerAccepted",
		attempts: 2,
		providerId: "resend-id",
	});
	expect(transport).toHaveBeenCalledTimes(2);
	expect(accepted.size).toBe(1);
	expect(await emailInbox(invitations)).toEqual([]);
});

it("keeps an ambiguous submission uncertain and skips Resend after the idempotency window", async () => {
	const jobs = startWorker("resend");
	transport.mockRejectedValue(new Error("lost response"));
	const receipt = await invitations.send(message, { key: "invitation:1" });
	await jobs.drain();
	now += 24 * 60 * 60 * 1000;
	await jobs.drain();
	expect(transport).toHaveBeenCalledTimes(1);
	expect(await invitations.status(receipt)).toMatchObject({
		state: "uncertain",
		attempts: 1,
		error: expect.stringContaining("window elapsed"),
	});
	expect(await invitations.send(message, { key: "invitation:1" })).toEqual(
		receipt,
	);
});

it("records definite rejection and caps retries for an ambiguous response", async () => {
	const jobs = startWorker("resend");
	transport.mockResolvedValueOnce(new Response("invalid", { status: 422 }));
	const rejected = await invitations.send(message, { key: "rejected" });
	await jobs.drain();
	expect(await invitations.status(rejected)).toMatchObject({
		state: "failed",
		attempts: 1,
	});
	expect(transport).toHaveBeenCalledTimes(1);
	const uncertain = await invitations.send(message, { key: "uncertain" });
	await jobs.drain({ includeDelayed: true });
	expect(transport).toHaveBeenCalledTimes(6);
	expect(await invitations.status(uncertain)).toMatchObject({
		state: "uncertain",
		attempts: 5,
		retry: {
			disposition: "stopped",
			reason: expect.stringContaining("budget is exhausted"),
		},
	});
	// A failed internal job must not reopen delivery through the generic retry command.
	await jobsClient.query("update telos_jobs set status='failed' where id=$1", [
		uncertain.id,
	]);
	await expect(jobs.retry(uncertain.id)).rejects.toThrow(/mail inspect/u);
	expect(await jobs.drain({ includeDelayed: true })).toBe(0);
});
