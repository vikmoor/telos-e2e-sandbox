CREATE TABLE "telos_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"operation" text NOT NULL,
	"input" jsonb NOT NULL,
	"submission_key" text,
	"fingerprint" text NOT NULL,
	"max_attempts" integer NOT NULL,
	"created_at" bigint NOT NULL
);

