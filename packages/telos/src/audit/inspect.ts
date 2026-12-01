import { and, desc, eq } from "drizzle-orm";
import { type Database, databaseResourceKey } from "../database/index.ts";
import { resolveResource } from "../internal/runtime/index.ts";
import { auditRecords as records } from "./schema.ts";
export type AuditRequest = {
	action: "audit.list" | "audit.inspect";
	log: string;
	module: string;
	id?: string;
	subject?: string;
	actor?: string;
	tenant?: string;
};
export async function inspectAudit(
	request: AuditRequest,
	databases: readonly { name: string; auditLogs?: readonly string[] }[],
) {
	const database = databases.find((db) => db.auditLogs?.includes(request.log));
	if (!database) throw new Error("Unknown audit log on this runtime.");
	const filters = [eq(records.log, request.log)];
	if (request.action === "audit.inspect" && !request.id)
		throw new Error("Audit inspection requires a record ID.");
	if (request.id) filters.push(eq(records.id, request.id));
	if (request.tenant) filters.push(eq(records.tenantId, request.tenant));
	for (const [ref, type, id] of [
		[request.subject, records.subjectType, records.subjectId],
		[request.actor, records.actorType, records.actorId],
	] as const) {
		if (!ref) continue;
		const i = ref.indexOf(":");
		if (i < 1 || i === ref.length - 1)
			throw new Error("Use type:id for actor and subject filters.");
		filters.push(eq(type, ref.slice(0, i)), eq(id, ref.slice(i + 1)));
	}
	const rows = await resolveResource<Database>(
		databaseResourceKey(database.name),
	)
		.select()
		.from(records)
		.where(and(...filters))
		.orderBy(desc(records.recordedAt), desc(records.id))
		.limit(100);
	if (request.action === "audit.list") return rows;
	if (!rows[0]) throw new Error("Audit record not found.");
	return rows[0];
}
