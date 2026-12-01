import {
	bigint,
	integer,
	jsonb,
	pgTable,
	text,
	unique,
} from "drizzle-orm/pg-core";
import type { EmailMessage, EmailState } from "./index.ts";

export const emailSubmissions = pgTable(
	"telos_email_submissions",
	{
		id: text("id").primaryKey(),
		mailer: text("mailer").notNull(),
		submissionKey: text("submission_key").notNull(),
		message: jsonb("message").$type<EmailMessage>().notNull(),
		transport: text("transport").$type<"local" | "resend">().notNull(),
		sender: text("sender").notNull(),
		state: text("state").$type<EmailState>().notNull(),
		attempts: integer("attempts").notNull().default(0),
		firstAttemptAt: bigint("first_attempt_at", { mode: "number" }),
		providerId: text("provider_id"),
		error: text("error"),
	},
	(table) => [unique().on(table.mailer, table.submissionKey)],
);
