import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("builds and boots a mailer-only app and sends via a mocked hosted transport", () => {
	const parent = resolve(import.meta.dirname, "../fixtures");
	mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, "email-"));
	const bin = resolve(import.meta.dirname, "bin/telos.ts");
	const run = (args: string[], input?: string) => {
		const result = spawnSync("bun", args, {
			cwd: root,
			input,
			timeout: 40_000,
			encoding: "utf8",
		});
		if (result.error) throw result.error;
		expect(result.status, result.stderr || result.stdout).toBe(0);
		return result.stdout;
	};
	try {
		writeFileSync(
			join(root, "tsconfig.json"),
			JSON.stringify({ extends: "../../../../tsconfig.base.json" }),
		);
		mkdirSync(join(root, "migrations"));
		writeFileSync(
			join(root, "telos.app.ts"),
			`
import { defineApplication } from "telos/app";
import { defineModule } from "telos/module";
import { query, command } from "telos/api";
import { database } from "telos/database";
import { mailer, send } from "telos/email";
import { secret } from "telos/secret";
export const db = database("Invitations", { migrations: "./migrations", outbox: true });
export const resendKey = secret("InvitationResendKey");
export const invitations = mailer("Invitations", { database: db, resend: { apiKey: resendKey } });
export const invite = command({}, async (input: { to: string }) =>
	db.unitOfWork(() => send(invitations, { to: input.to, subject: "Invitation", html: "<p>Welcome!</p>" }, { key: "invite:1" })));
export const status = query({}, async (receipt: { id: string; mailer: string }) => invitations.status(receipt));
export default defineApplication({
	name: "email-test",
	modules: [defineModule({ name: "invites", endpoints: { invite, status }, databases: [db], secrets: [resendKey], mailers: [invitations] })],
});`,
		);
		run([bin, "db", "make-migration", "create_outbox"]);
		const catalog = JSON.parse(run([bin, "catalog", "--json"]));
		expect(catalog).toMatchObject({
			mailers: [
				{
					name: "Invitations",
					database: "Invitations",
					senderEnv: "MAIL_FROM",
					apiKey: "InvitationResendKey",
				},
			],
			modules: [{ name: "invites", mailers: ["Invitations"] }],
		});
		run([bin, "build"]);
		expect(
			JSON.parse(readFileSync(join(root, ".telos/build/manifest.json"), "utf8"))
				.databases,
		).toContainEqual({
			name: "TelosJobs",
			migrations: "databases/TelosJobs/migrations",
		});
		run([
			"--eval",
			`
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { startApp } from "telos/internal/host";
import { emailInbox } from "telos/testing";
import { invitations } from "./telos.app.ts";
globalThis.fetch = async () => { throw new Error("Local email must use its inbox."); };
const manifest = JSON.parse(readFileSync(".telos/gen/manifest.json", "utf8"));
const app = await startApp({ root: process.cwd(), manifest, mode: "test" });
try {
	const result = await app.control({ action: "invoke", operation: "invites.invite", input: { to: "guest@example.test" } });
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.deepEqual(await emailInbox(invitations), []);
	assert.equal(await app.jobs.drain(), 1);
	const messages = await emailInbox(invitations, result.value);
	assert.equal(messages.length, 1);
	assert.equal(messages[0].id, result.value.id);
	await app.reset();
	assert.deepEqual(await emailInbox(invitations), []);
} finally {
	await app.dispose();
}
`,
		]);

		const localReceipt = JSON.parse(
			run(
				[bin, "invoke", "invites.invite", "--input", "-"],
				'{"to":"guest@example.test"}',
			),
		).value;
		expect(
			JSON.parse(
				run([bin, "mail", "inspect", localReceipt.mailer, localReceipt.id]),
			),
		).toMatchObject({
			ok: true,
			value: {
				...localReceipt,
				state: "queued",
				retry: { disposition: "scheduled", nextAttemptAt: expect.any(Number) },
			},
		});

		const output = run([
			"--eval",
			`
import assert from "node:assert/strict";
import { migrateDeployed } from "telos/internal/deployed";
const databases = {};
for (const name of ["Invitations", "TelosJobs"]) {
	const url = "pglite://" + process.cwd() + "/deployed-" + name;
	await migrateDeployed({ url, migrations: ".telos/build/databases/" + name + "/migrations" });
	databases[name] = { url };
}
process.env.TELOS_BINDINGS = JSON.stringify({ databases, secrets: { InvitationResendKey: "mock-key" }, jobsWorker: false });
process.env.MAIL_FROM = "invite@example.test";
const requests = [];
globalThis.fetch = async (url, options) => {
	assert.equal(url, "https://api.resend.com/emails");
	const headers = new Headers(options.headers);
	assert.equal(headers.get("authorization"), "Bearer mock-key");
	requests.push({ key: headers.get("idempotency-key"), message: JSON.parse(options.body) });
	return Response.json({ id: "hosted-id" });
};
const { app } = await import("./.telos/build/runtimes/application/index.js");
try {
	const result = await app.control({ action: "invoke", operation: "invites.invite", input: { to: "guest@example.test" } });
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.deepEqual(requests, []);
	await app.jobs.drain();
	const status = await app.control({ action: "mail.inspect", ...result.value });
	console.log(JSON.stringify({ status, receipt: result.value, requests }));
} finally {
	await app.dispose();
}
`,
		]);
		const data = JSON.parse(output.trim().split("\n").at(-1) ?? "null");
		expect(data.status).toMatchObject({
			ok: true,
			value: {
				state: "providerAccepted",
				attempts: 1,
				providerId: "hosted-id",
			},
		});
		expect(data.requests).toEqual([
			{
				key: data.receipt.id,
				message: {
					from: "invite@example.test",
					to: ["guest@example.test"],
					subject: "Invitation",
					html: "<p>Welcome!</p>",
				},
			},
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 120_000);
