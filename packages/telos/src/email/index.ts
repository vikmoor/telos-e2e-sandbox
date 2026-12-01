import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { ApiError } from "../api/index.ts";
import {
	DATABASE_META,
	type Database,
	databaseResourceKey,
} from "../database/index.ts";
import { outboxEntries } from "../database/outbox.ts";
import { assertWritable } from "../internal/runtime/effects.ts";
import { resolveResource } from "../internal/runtime/index.ts";
import {
	assertSubmissionKey,
	JOBS_RESOURCE,
} from "../internal/runtime/invoke.ts";
import {
	currentUnitOfWork,
	recordInUnitOfWork,
} from "../internal/runtime/transaction.ts";
import { canonicalJson } from "../internal/wire/index.ts";
import type { JobStore } from "../jobs/store.ts";
import type { Secret } from "../secret/index.ts";
import {
	EMAIL_ATTEMPTS,
	EMAIL_FINGERPRINT,
	EMAIL_RETRY_WINDOW_MS,
	type EmailBinding,
	emailDatabase,
	emailOperation,
	emailResourceKey,
} from "./internal.ts";
import { emailSubmissions } from "./schema.ts";

export type EmailMessage = {
	readonly to: string;
	readonly subject: string;
	readonly text?: string;
	readonly html?: string;
};
export type EmailReceipt = { readonly id: string; readonly mailer: string };
export type EmailState = "queued" | "providerAccepted" | "failed" | "uncertain";
export type EmailRetry = (
	| { readonly disposition: "awaitingRelay" }
	| { readonly disposition: "scheduled"; readonly nextAttemptAt: number }
	| { readonly disposition: "running"; readonly recoverAfter: number }
	| { readonly disposition: "stopped"; readonly reason: string }
) & { readonly deadline?: number };

export type EmailStatus = EmailReceipt & {
	readonly state: EmailState;
	readonly attempts: number;
	readonly retry: EmailRetry;
	readonly providerId?: string;
	readonly error?: string;
};

export type MailerOptions = {
	/** The same outbox-enabled database that owns the transaction submitting the email. */
	readonly database: Pick<
		Database,
		"kind" | "name" | "unitOfWork" | typeof DATABASE_META
	>;
	readonly resend: {
		/** Environment variable containing the complete From address. */
		readonly senderEnv?: string;
		readonly apiKey: Secret;
	};
};

export type Mailer = Readonly<
	MailerOptions & {
		kind: "mailer";
		resend: MailerOptions["resend"] & { readonly senderEnv: string };
		name: string;
		enqueue: (
			message: EmailMessage,
			options: { readonly key: string },
		) => Promise<EmailReceipt>;
		send: Mailer["enqueue"];
		status: (receipt: EmailReceipt) => Promise<EmailStatus | null>;
	}
>;

export function mailer(name: string, options: MailerOptions): Mailer {
	if (!/^[A-Z][A-Za-z0-9]*$/u.test(name))
		throw new Error(`Mailer name "${name}" must be PascalCase.`);
	if (
		options.database[DATABASE_META].schema?.telosEmailSubmissions !==
		emailSubmissions
	)
		throw new Error(`Mailer "${name}" requires a database with outbox: true.`);
	const senderEnv = options.resend.senderEnv ?? "MAIL_FROM";
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(senderEnv))
		throw new Error(
			`Mailer "${name}" requires a valid sender environment variable name.`,
		);
	const submit: Mailer["enqueue"] = (message, options) =>
		enqueue(handle, message, options);
	const handle: Mailer = Object.freeze({
		...options,
		resend: Object.freeze({ ...options.resend, senderEnv }),
		kind: "mailer",
		name,
		enqueue: submit,
		send: submit,
		status: (receipt: EmailReceipt) => emailStatus(handle, receipt),
	});
	return handle;
}

export { enqueue as send };

export async function enqueue(
	handle: Mailer,
	message: EmailMessage,
	options: { readonly key: string },
): Promise<EmailReceipt> {
	assertWritable("enqueue email");
	const key = options?.key;
	if (typeof key !== "string")
		throw new ApiError("bad_request", "Email requires a submission key.");
	assertSubmissionKey(key);
	const { to, subject, text, html } = message;
	if (
		typeof to !== "string" ||
		!to.trim() ||
		/[\r\n]/u.test(to) ||
		typeof subject !== "string" ||
		!subject.trim() ||
		/[\r\n]/u.test(subject) ||
		(text !== undefined && typeof text !== "string") ||
		(html !== undefined && typeof html !== "string") ||
		!(text || html)
	)
		throw new ApiError(
			"bad_request",
			"Email requires a recipient, subject, and rendered text or HTML.",
		);
	const snapshot: EmailMessage = {
		to,
		subject,
		...(text === undefined ? {} : { text }),
		...(html === undefined ? {} : { html }),
	};
	const binding = resolveResource<EmailBinding>(emailResourceKey(handle.name));
	const databaseKey = databaseResourceKey(handle.database.name);
	const frame = currentUnitOfWork();
	if (frame && !frame.transactions.has(databaseKey))
		throw new Error(
			`Mailer "${handle.name}" must use the database of the active unit of work.`,
		);
	return handle.database.unitOfWork(async () => {
		const transaction = currentUnitOfWork();
		if (!transaction?.transactions.has(databaseKey))
			throw new Error(
				"Email submission requires an active database transaction.",
			);
		const tx = emailDatabase(handle);
		const id = randomUUID();
		const [inserted] = await tx
			.insert(emailSubmissions)
			.values({
				id,
				mailer: handle.name,
				submissionKey: key,
				message: snapshot,
				transport: binding.kind,
				sender: binding.sender,
				state: "queued",
			})
			.onConflictDoNothing({
				target: [emailSubmissions.mailer, emailSubmissions.submissionKey],
			})
			.returning({ id: emailSubmissions.id });
		if (!inserted) {
			const [existing] = await tx
				.select()
				.from(emailSubmissions)
				.where(
					and(
						eq(emailSubmissions.mailer, handle.name),
						eq(emailSubmissions.submissionKey, key),
					),
				);
			if (
				!existing ||
				canonicalJson(existing.message) !== canonicalJson(snapshot)
			)
				throw new ApiError(
					"conflict",
					"Email submission key already identifies a different message.",
				);
			return { id: existing.id, mailer: handle.name };
		}
		await recordInUnitOfWork(transaction, {
			id,
			databaseKey,
			operation: emailOperation(handle.name),
			input: null,
			fingerprint: EMAIL_FINGERPRINT,
			maxAttempts: EMAIL_ATTEMPTS,
		});
		return { id, mailer: handle.name };
	});
}

export async function emailStatus(
	handle: Mailer,
	receipt: EmailReceipt,
): Promise<EmailStatus | null> {
	if (receipt.mailer !== handle.name) return null;
	const db = emailDatabase(handle);
	const [row] = await db
		.select()
		.from(emailSubmissions)
		.where(
			and(
				eq(emailSubmissions.id, receipt.id),
				eq(emailSubmissions.mailer, handle.name),
			),
		);
	if (!row) return null;
	return {
		id: row.id,
		mailer: row.mailer,
		state: row.state,
		attempts: row.attempts,
		retry: await emailRetry(handle, row, db),
		...(row.providerId === null ? {} : { providerId: row.providerId }),
		...(row.error === null ? {} : { error: row.error }),
	};
}

async function emailRetry(
	handle: Mailer,
	row: typeof emailSubmissions.$inferSelect,
	db: ReturnType<typeof emailDatabase>,
): Promise<EmailRetry> {
	const deadline =
		row.firstAttemptAt === null
			? undefined
			: row.firstAttemptAt + EMAIL_RETRY_WINDOW_MS;
	const window = deadline === undefined ? {} : { deadline };
	if (row.state === "providerAccepted")
		return { disposition: "stopped", reason: "Provider accepted the message." };
	if (row.state === "failed")
		return {
			...window,
			disposition: "stopped",
			reason: row.error ?? "Delivery failed.",
		};

	const [outbox] = await db
		.select({ id: outboxEntries.id })
		.from(outboxEntries)
		.where(
			and(
				eq(outboxEntries.id, row.id),
				eq(outboxEntries.operation, emailOperation(handle.name)),
			),
		);
	const job = await resolveResource<JobStore>(JOBS_RESOURCE).inspectTiming(
		row.id,
		emailOperation(handle.name),
	);
	if (job?.status === "pending") {
		if (
			deadline !== undefined &&
			Math.max(job.availableAt, job.checkedAt) >= deadline
		)
			return {
				...window,
				disposition: "stopped",
				reason:
					"The next attempt falls outside the provider idempotency window.",
			};
		return {
			...window,
			disposition: "scheduled",
			nextAttemptAt: job.availableAt,
		};
	}
	if (job?.status === "running")
		return {
			...window,
			disposition: "running",
			recoverAfter: job.leaseUntil ?? job.availableAt,
		};
	if (!job && outbox) return { ...window, disposition: "awaitingRelay" };
	return {
		...window,
		disposition: "stopped",
		reason:
			job && job.attempts >= job.maxAttempts && row.state === "uncertain"
				? "The automatic attempt budget is exhausted. Verify delivery before submitting another email."
				: (job?.error?.message ??
					row.error ??
					"No active delivery job. Verify delivery before submitting another email."),
	};
}
