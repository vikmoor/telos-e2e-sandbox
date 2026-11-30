import {
	bigint,
	boolean,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	serial,
	text,
} from "drizzle-orm/pg-core";

export const workspaceSettings = pgTable("workspace_settings", {
	workspaceId: text("workspace_id").primaryKey(),
	stateBackend: text("state_backend").notNull().default("telos_managed"),
	awsHostConnectionId: text("aws_host_connection_id"),
	executorKind: text("executor_kind").notNull().default("aws_codebuild"),
	createdAt: text("created_at").notNull(),
	updatedAt: text("updated_at").notNull(),
});

export const githubInstallations = pgTable("github_installations", {
	installationId: bigint("installation_id", { mode: "number" }).primaryKey(),
	workspaceId: text("workspace_id").notNull(),
	accountLogin: text("account_login").notNull(),
	installedByUserId: text("installed_by_user_id"),
	installedAt: text("installed_at").notNull(),
});

export const workspaceLeases = pgTable("workspace_leases", {
	workspaceId: text("workspace_id").primaryKey(),
	owner: text("owner").notNull(),
	until: bigint("until", { mode: "number" }).notNull().default(0),
	dirty: boolean("dirty").notNull().default(false),
	lastReconciledAt: text("last_reconciled_at"),
});

export const runnerTokens = pgTable("runner_tokens", {
	tokenHash: text("token_hash").primaryKey(),
	workspaceId: text("workspace_id").notNull(),
	project: text("project").notNull(),
	jobKind: text("job_kind").notNull(),
	jobId: text("job_id").notNull(),
	targetJson: jsonb("target_json"),
	expiresAt: text("expires_at").notNull(),
	revokedAt: text("revoked_at"),
	createdAt: text("created_at").notNull(),
});

export const awsAnnouncements = pgTable("aws_announcements", {
	externalIdHash: text("external_id_hash").primaryKey(),
	workspaceId: text("workspace_id").notNull(),
	connectionName: text("connection_name").notNull(),
	createdAt: text("created_at").notNull(),
});

export const secrets = pgTable(
	"secrets",
	{
		workspaceId: text("workspace_id").notNull(),
		project: text("project").notNull(),
		stage: text("stage").notNull(),
		name: text("name").notNull(),
		ciphertext: text("ciphertext").notNull(),
		encryptedDek: text("encrypted_dek").notNull(),
		version: integer("version").notNull().default(1),
		updatedAt: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.workspaceId, table.project, table.stage, table.name],
		}),
	],
);

export const projectConfigs = pgTable(
	"project_configs",
	{
		workspaceId: text("workspace_id").notNull(),
		project: text("project").notNull(),
		documentJson: jsonb("document_json").notNull(),
		version: integer("version").notNull().default(1),
		updatedAt: text("updated_at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.workspaceId, table.project] })],
);

export const catalogs = pgTable(
	"catalogs",
	{
		workspaceId: text("workspace_id").notNull(),
		project: text("project").notNull(),
		fingerprint: text("fingerprint").notNull(),
		catalogJson: jsonb("catalog_json"),
		modelJson: jsonb("model_json"),
		storyboardJson: jsonb("storyboard_json"),
		updatedAt: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.workspaceId, table.project, table.fingerprint],
		}),
	],
);

export const resources = pgTable(
	"resources",
	{
		workspaceId: text("workspace_id").notNull(),
		project: text("project").notNull(),
		stage: text("stage").notNull(),
		kind: text("kind").notNull(),
		name: text("name").notNull(),
		recordJson: jsonb("record_json").notNull(),
		version: integer("version").notNull().default(1),
		updatedAt: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [
				table.workspaceId,
				table.project,
				table.stage,
				table.kind,
				table.name,
			],
		}),
	],
);

export const previews = pgTable(
	"previews",
	{
		workspaceId: text("workspace_id").notNull(),
		project: text("project").notNull(),
		name: text("name").notNull(),
		recordJson: jsonb("record_json").notNull(),
		version: integer("version").notNull().default(1),
		updatedAt: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.workspaceId, table.project, table.name] }),
	],
);

export const receipts = pgTable("receipts", {
	id: serial("id").primaryKey(),
	workspaceId: text("workspace_id").notNull(),
	project: text("project").notNull(),
	stage: text("stage").notNull(),
	isCurrent: boolean("is_current").notNull().default(false),
	runId: text("run_id"),
	deployedAt: text("deployed_at").notNull(),
	receiptJson: jsonb("receipt_json").notNull(),
	version: integer("version").notNull().default(1),
});

export const footprints = pgTable(
	"footprints",
	{
		workspaceId: text("workspace_id").notNull(),
		project: text("project").notNull(),
		stage: text("stage").notNull(),
		attempt: text("attempt").notNull(),
		footprintJson: jsonb("footprint_json").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.workspaceId, table.project, table.stage, table.attempt],
		}),
	],
);
