import { and, eq } from "drizzle-orm";
import { bindResource, resolveResource } from "../internal/runtime/index.ts";
import type { InternalJobHandlers } from "../jobs/store.ts";
import type { EmailReceipt, Mailer } from "./index.ts";
import {
	EMAIL_FINGERPRINT,
	EMAIL_RETRY_WINDOW_MS,
	type EmailBinding,
	emailDatabase,
	emailOperation,
	emailResourceKey,
} from "./internal.ts";
import { emailSubmissions } from "./schema.ts";

const REQUEST_TIMEOUT_MS = 10_000;
type Row = typeof emailSubmissions.$inferSelect;
type Delivery =
	| { kind: "accepted"; id: string }
	| { kind: "rejected" | "throttled" | "ambiguous"; error: string };

async function submitToResend(
	row: Row,
	apiKey: string,
	transport: typeof fetch,
): Promise<Delivery> {
	try {
		const response = await transport("https://api.resend.com/emails", {
			method: "POST",
			redirect: "error",
			headers: {
				Authorization: `Bearer ${apiKey}`,
				"Content-Type": "application/json",
				"Idempotency-Key": row.id,
			},
			body: JSON.stringify({
				from: row.sender,
				...row.message,
				to: [row.message.to],
			}),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (response.ok) {
			const body = (await response.json()) as { id?: unknown } | null;
			if (typeof body?.id === "string" && body.id)
				return { kind: "accepted", id: body.id };
			return {
				kind: "ambiguous",
				error: "Resend response did not contain a message ID.",
			};
		}
		await response.body?.cancel();
		const error = `Resend returned HTTP ${response.status}.`;
		if (response.status === 429) return { kind: "throttled", error };
		if (
			response.status >= 400 &&
			response.status < 500 &&
			response.status !== 408 &&
			response.status !== 409
		)
			return { kind: "rejected", error };
		return { kind: "ambiguous", error };
	} catch {
		return {
			kind: "ambiguous",
			error: "Resend response was lost or unreadable.",
		};
	}
}

export function bindMailers(
	mailers: readonly Mailer[],
	mode: EmailBinding["kind"],
	env: NodeJS.ProcessEnv = process.env,
	transport: typeof fetch = fetch,
	now: () => number = Date.now,
): InternalJobHandlers {
	return Object.fromEntries(
		mailers.map((handle) => {
			const sender =
				env[handle.resend.senderEnv]?.trim() ||
				(mode === "local" ? "telos@example.test" : undefined);
			if (!sender || /[\r\n]/u.test(sender))
				throw new Error(
					`Mailer "${handle.name}" requires a valid sender in ${handle.resend.senderEnv}.`,
				);
			const binding: EmailBinding = { kind: mode, sender };
			bindResource(emailResourceKey(handle.name), binding);
			return [
				emailOperation(handle.name),
				{
					fingerprint: EMAIL_FINGERPRINT,
					run: (id, attempt, maxAttempts) =>
						deliver(handle, id, attempt < maxAttempts, transport, now),
				},
			];
		}),
	);
}

async function deliver(
	handle: Mailer,
	id: string,
	mayRetry: boolean,
	transport: typeof fetch,
	now: () => number,
): Promise<void> {
	const db = emailDatabase(handle);
	const match = and(
		eq(emailSubmissions.id, id),
		eq(emailSubmissions.mailer, handle.name),
	);
	const [row] = await db.select().from(emailSubmissions).where(match);
	if (!row || row.state === "providerAccepted" || row.state === "failed")
		return;
	const binding = resolveResource<EmailBinding>(emailResourceKey(handle.name));
	const fence = and(
		match,
		eq(emailSubmissions.attempts, row.attempts),
		eq(emailSubmissions.state, row.state),
	);
	if (row.transport !== binding.kind) {
		await db
			.update(emailSubmissions)
			.set({
				state: row.state === "uncertain" ? "uncertain" : "failed",
				error: "Email transport changed after submission.",
			})
			.where(fence);
		return;
	}
	if (row.transport === "local") {
		await db
			.update(emailSubmissions)
			.set({
				state: "providerAccepted",
				attempts: row.attempts + 1,
				providerId: row.id,
				error: null,
			})
			.where(fence);
		return;
	}
	const timestamp = now();
	const firstAttemptAt = row.firstAttemptAt ?? timestamp;
	const deadline = firstAttemptAt + EMAIL_RETRY_WINDOW_MS;
	if (timestamp >= deadline) {
		await db
			.update(emailSubmissions)
			.set({
				error:
					"Resend's idempotency window elapsed before acceptance could be confirmed.",
			})
			.where(fence);
		return;
	}
	let key: string;
	try {
		key = handle.resend.apiKey();
		if (!key.trim()) throw new Error("Empty API key.");
	} catch {
		if (mayRetry) throw new Error("Resend API key is unavailable.");
		await db
			.update(emailSubmissions)
			.set({
				state: row.state === "uncertain" ? "uncertain" : "failed",
				error: "Resend API key is unavailable.",
			})
			.where(fence);
		return;
	}
	// Record possible acceptance before I/O so a worker crash preserves the deadline.
	const attempts = row.attempts + 1;
	const started = await db
		.update(emailSubmissions)
		.set({
			state: "uncertain",
			attempts,
			firstAttemptAt,
			error: null,
		})
		.where(fence)
		.returning({ id: emailSubmissions.id });
	if (started.length === 0)
		throw new Error("Another worker changed the email submission.");
	const completion = and(
		match,
		eq(emailSubmissions.attempts, attempts),
		eq(emailSubmissions.state, "uncertain"),
	);
	if (now() >= deadline) {
		await db
			.update(emailSubmissions)
			.set({
				error:
					"Resend's idempotency window elapsed before acceptance could be confirmed.",
			})
			.where(completion);
		return;
	}
	const result = await submitToResend(row, key, transport);
	if (result.kind === "accepted") {
		await db
			.update(emailSubmissions)
			.set({
				state: "providerAccepted",
				providerId: result.id,
				error: null,
			})
			.where(match);
		return;
	}
	const uncertain = row.state === "uncertain" || result.kind === "ambiguous";
	const retry = mayRetry && result.kind !== "rejected";
	await db
		.update(emailSubmissions)
		.set({
			state: uncertain ? "uncertain" : retry ? "queued" : "failed",
			firstAttemptAt: uncertain ? firstAttemptAt : null,
			error: result.error,
		})
		.where(completion);
	if (retry) throw new Error(result.error);
}

/** The durable local inbox contains messages accepted by the local transport. */
export async function emailInbox(handle: Mailer, receipt?: EmailReceipt) {
	if (receipt && receipt.mailer !== handle.name) return [];
	const rows = await emailDatabase(handle)
		.select()
		.from(emailSubmissions)
		.where(
			and(
				eq(emailSubmissions.mailer, handle.name),
				eq(emailSubmissions.transport, "local"),
				receipt ? eq(emailSubmissions.id, receipt.id) : undefined,
				eq(emailSubmissions.state, "providerAccepted"),
			),
		);
	return rows.map(({ id, mailer, sender, message }) => ({
		id,
		mailer,
		from: sender,
		...message,
	}));
}
