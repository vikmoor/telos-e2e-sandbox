CREATE TABLE IF NOT EXISTS "user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL UNIQUE,
	"email_verified" boolean NOT NULL DEFAULT false,
	"image" text,
	"created_at" timestamp NOT NULL,
	"updated_at" timestamp NOT NULL
);

CREATE TABLE IF NOT EXISTS "session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL UNIQUE,
	"created_at" timestamp NOT NULL,
	"updated_at" timestamp NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"active_organization_id" text
);
CREATE INDEX IF NOT EXISTS "session_user_id_idx" ON "session" ("user_id");

CREATE TABLE IF NOT EXISTS "account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp NOT NULL,
	"updated_at" timestamp NOT NULL
);
CREATE INDEX IF NOT EXISTS "account_user_id_idx" ON "account" ("user_id");

CREATE TABLE IF NOT EXISTS "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp NOT NULL,
	"updated_at" timestamp NOT NULL
);

CREATE TABLE IF NOT EXISTS "organization" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL UNIQUE,
	"logo" text,
	"created_at" timestamp NOT NULL,
	"metadata" text
);

CREATE TABLE IF NOT EXISTS "member" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
	"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"role" text NOT NULL,
	"created_at" timestamp NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "member_org_user_uniq" ON "member" ("organization_id", "user_id");
CREATE INDEX IF NOT EXISTS "member_user_id_idx" ON "member" ("user_id");

CREATE TABLE IF NOT EXISTS "invitation" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
	"email" text NOT NULL,
	"role" text,
	"status" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp NOT NULL,
	"inviter_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "invitation_org_idx" ON "invitation" ("organization_id");

CREATE TABLE IF NOT EXISTS "device_code" (
	"id" text PRIMARY KEY NOT NULL,
	"device_code" text NOT NULL,
	"user_code" text NOT NULL,
	"user_id" text,
	"expires_at" timestamp NOT NULL,
	"status" text NOT NULL,
	"last_polled_at" timestamp,
	"polling_interval" integer,
	"client_id" text,
	"scope" text
);
CREATE INDEX IF NOT EXISTS "device_code_user_code_idx" ON "device_code" ("user_code");

CREATE TABLE IF NOT EXISTS "workspace_settings" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"state_backend" text NOT NULL DEFAULT 'telos_managed',
	"aws_host_connection_id" text,
	"executor_kind" text NOT NULL DEFAULT 'aws_codebuild',
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);

CREATE TABLE IF NOT EXISTS "github_installations" (
	"installation_id" bigint PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"account_login" text NOT NULL,
	"installed_by_user_id" text,
	"installed_at" text NOT NULL
);
CREATE INDEX IF NOT EXISTS "github_installations_workspace_idx" ON "github_installations" ("workspace_id");

CREATE TABLE IF NOT EXISTS "workspace_leases" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"until" bigint NOT NULL DEFAULT 0,
	"dirty" boolean NOT NULL DEFAULT false,
	"last_reconciled_at" text
);

CREATE TABLE IF NOT EXISTS "runner_tokens" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"project" text NOT NULL,
	"job_kind" text NOT NULL,
	"job_id" text NOT NULL,
	"target_json" jsonb,
	"expires_at" text NOT NULL,
	"revoked_at" text,
	"created_at" text NOT NULL
);
CREATE INDEX IF NOT EXISTS "runner_tokens_workspace_job_idx" ON "runner_tokens" ("workspace_id", "job_id");

CREATE TABLE IF NOT EXISTS "aws_announcements" (
	"external_id_hash" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"connection_name" text NOT NULL,
	"created_at" text NOT NULL
);

CREATE TABLE IF NOT EXISTS "secrets" (
	"workspace_id" text NOT NULL,
	"project" text NOT NULL,
	"stage" text NOT NULL,
	"name" text NOT NULL,
	"ciphertext" text NOT NULL,
	"encrypted_dek" text NOT NULL,
	"version" integer NOT NULL DEFAULT 1,
	"updated_at" text NOT NULL,
	PRIMARY KEY ("workspace_id", "project", "stage", "name")
);
CREATE INDEX IF NOT EXISTS "secrets_workspace_project_stage_idx" ON "secrets" ("workspace_id", "project", "stage");

CREATE TABLE IF NOT EXISTS "project_configs" (
	"workspace_id" text NOT NULL,
	"project" text NOT NULL,
	"document_json" jsonb NOT NULL,
	"version" integer NOT NULL DEFAULT 1,
	"updated_at" text NOT NULL,
	PRIMARY KEY ("workspace_id", "project")
);

CREATE TABLE IF NOT EXISTS "catalogs" (
	"workspace_id" text NOT NULL,
	"project" text NOT NULL,
	"fingerprint" text NOT NULL,
	"catalog_json" jsonb,
	"model_json" jsonb,
	"storyboard_json" jsonb,
	"updated_at" text NOT NULL,
	PRIMARY KEY ("workspace_id", "project", "fingerprint")
);

CREATE TABLE IF NOT EXISTS "resources" (
	"workspace_id" text NOT NULL,
	"project" text NOT NULL,
	"stage" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"record_json" jsonb NOT NULL,
	"version" integer NOT NULL DEFAULT 1,
	"updated_at" text NOT NULL,
	PRIMARY KEY ("workspace_id", "project", "stage", "kind", "name")
);
CREATE INDEX IF NOT EXISTS "resources_workspace_project_idx" ON "resources" ("workspace_id", "project");

CREATE TABLE IF NOT EXISTS "previews" (
	"workspace_id" text NOT NULL,
	"project" text NOT NULL,
	"name" text NOT NULL,
	"record_json" jsonb NOT NULL,
	"version" integer NOT NULL DEFAULT 1,
	"updated_at" text NOT NULL,
	PRIMARY KEY ("workspace_id", "project", "name")
);

CREATE TABLE IF NOT EXISTS "receipts" (
	"id" serial PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"project" text NOT NULL,
	"stage" text NOT NULL,
	"is_current" boolean NOT NULL DEFAULT false,
	"run_id" text,
	"deployed_at" text NOT NULL,
	"receipt_json" jsonb NOT NULL,
	"version" integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS "receipts_current_uniq" ON "receipts" ("workspace_id", "project", "stage") WHERE "is_current" = true;
CREATE INDEX IF NOT EXISTS "receipts_workspace_project_stage_idx" ON "receipts" ("workspace_id", "project", "stage", "id" DESC);

CREATE TABLE IF NOT EXISTS "footprints" (
	"workspace_id" text NOT NULL,
	"project" text NOT NULL,
	"stage" text NOT NULL,
	"attempt" text NOT NULL,
	"footprint_json" jsonb NOT NULL,
	"created_at" text NOT NULL,
	PRIMARY KEY ("workspace_id", "project", "stage", "attempt")
);
CREATE INDEX IF NOT EXISTS "footprints_workspace_project_idx" ON "footprints" ("workspace_id", "project");
