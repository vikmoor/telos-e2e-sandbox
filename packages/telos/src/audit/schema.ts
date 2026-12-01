import { getTableName, is, Table } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
export const auditRecords = pgTable(
	"telos_audit_records",
	{
		id: text("id").primaryKey(),
		log: text("log").notNull(),
		action: text("action").notNull(),
		actorType: text("actor_type").notNull(),
		actorId: text("actor_id").notNull(),
		subjectType: text("subject_type").notNull(),
		subjectId: text("subject_id").notNull(),
		tenantId: text("tenant_id"),
		facts: jsonb("facts").notNull(),
		operation: text("operation"),
		traceId: text("trace_id"),
		recordedAt: timestamp("recorded_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(t) => [
		index("telos_audit_subject").on(
			t.log,
			t.subjectType,
			t.subjectId,
			t.recordedAt,
		),
		index("telos_audit_actor").on(t.log, t.actorType, t.actorId, t.recordedAt),
	],
);

export function withAuditSchema(schema: Record<string, unknown> | undefined) {
	if (
		schema &&
		("telosAuditRecords" in schema ||
			Object.values(schema).some(
				(v) => is(v, Table) && getTableName(v) === getTableName(auditRecords),
			))
	)
		throw new Error("telos_audit_records is reserved for auditing.");
	return { ...schema, telosAuditRecords: auditRecords };
}
