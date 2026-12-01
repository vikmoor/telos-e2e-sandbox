import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { databaseResourceKey } from "../database/index.ts";
import { resolveResource } from "../internal/runtime/index.ts";
import { currentUnitOfWork } from "../internal/runtime/transaction.ts";
import type { Mailer } from "./index.ts";

export const EMAIL_FINGERPRINT = "telos.email.v1";
// Leave time for the entire request before Resend's 24-hour retention expires.
export const EMAIL_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000 - 60_000;
export const EMAIL_ATTEMPTS = 5;
export const emailOperation = (name: string) => `telos.email.${name}`;
export const emailResourceKey = (name: string) => `mailer:${name}`;

export type EmailBinding = {
	readonly kind: "local" | "resend";
	readonly sender: string;
};

export function emailDatabase(handle: Mailer): PgDatabase<PgQueryResultHKT> {
	const key = databaseResourceKey(handle.database.name);
	const frame = currentUnitOfWork();
	if (frame?.activeSavepoint)
		throw new Error(
			"Await the active savepoint before reading email in the enclosing transaction.",
		);
	if (frame?.savepointDatabase && frame.savepointDatabase !== key)
		throw new Error("A savepoint cannot access another database.");
	return (
		(frame?.transactions.get(key) as
			| PgDatabase<PgQueryResultHKT>
			| undefined) ?? resolveResource<PgDatabase<PgQueryResultHKT>>(key)
	);
}
