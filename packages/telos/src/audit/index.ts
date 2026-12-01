import { randomUUID } from "node:crypto";
import { type Database, databaseResourceKey } from "../database/index.ts";
import { assertWritable } from "../internal/runtime/effects.ts";
import { currentUnitOfWork } from "../internal/runtime/transaction.ts";
import { currentTrace, runtimeSpan } from "../trace/index.ts";
import { auditRecords } from "./schema.ts";

type Identity = { readonly type: string; readonly id: string };
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Actions = Record<string, Record<string, Json>>;
type Entry<A extends Actions> = {
	[K in keyof A & string]: {
		action: K;
		actor: Identity;
		subject: Identity;
		tenantId?: string;
		facts: A[K];
	};
}[keyof A & string];
export function auditLog<A extends Actions = Actions>(
	name: string,
	options: { database: Pick<Database, "kind" | "name" | "insert"> },
) {
	if (!/^[A-Z][A-Za-z0-9]*$/.test(name))
		throw new Error("Audit log names must be PascalCase.");
	return {
		kind: "auditLog" as const,
		name,
		async record(entry: Entry<A>) {
			assertWritable("record an audit entry");
			if (
				!currentUnitOfWork()?.transactions.has(
					databaseResourceKey(options.database.name),
				)
			)
				throw new Error(
					"Audit records require an active unit of work on their database.",
				);
			const id = randomUUID();
			const ctx = currentTrace();
			await runtimeSpan(
				"audit",
				name,
				async () =>
					options.database.insert(auditRecords).values({
						id,
						log: name,
						action: entry.action,
						actorType: entry.actor.type,
						actorId: entry.actor.id,
						subjectType: entry.subject.type,
						subjectId: entry.subject.id,
						tenantId: entry.tenantId,
						facts: entry.facts,
						operation: ctx?.operation,
						traceId: ctx?.traceId,
					}),
				{ recordId: id },
			);
			return id;
		},
	};
}
