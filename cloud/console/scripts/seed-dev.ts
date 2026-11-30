import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { buildCatalog, buildModel, generate } from "@telos/compiler";
import { awsHost } from "@telos/provider-aws";
import { CLOCK_RESOURCE_KEY, SystemClock } from "telos/clock";
import { databaseResourceKey } from "telos/database";
import { openDeployedDatabase } from "telos/internal/deployed";
import { bindResource } from "telos/internal/runtime";
import {
	ACTIVE_PROJECT,
	CONSOLE_RECORDS_PROJECT,
	type ConfigDocument,
	type DeploymentReceipt,
	type ManagedInstance,
	PROJECTS,
	REQUIREMENTS_STAGE,
	readCommittedAccess,
	WORKER_PROTOCOL,
	writeConnection,
} from "telos/platform";
import { putStoredReceipt, withFixtures } from "telos/platform/fixtures";

type FixtureHost = ReturnType<typeof withFixtures>;

import { portResourceKey } from "telos/port";
import { withWorkspace } from "~registry/access/workspace-context.ts";
import { schema } from "~registry/database/schema/index.ts";
import {
	deploymentSettingsRevision,
	documentRevision,
} from "~registry/features/config/settings.ts";
import { populateDemoHost } from "~registry/ports/host/demo.ts";
import { postgresHost } from "~registry/ports/host/host.postgres.ts";
import { kmsVault } from "~registry/ports/vault/vault.kms.ts";

const OWNER_EMAIL = "owner@acme.dev";
const MEMBER_EMAIL = "member@acme.dev";
const PENDING_EMAIL = "admin@acme.dev";
const DEMO_PASSWORD = "telos-demo-123";
const WORKSPACE_SLUG = "acme";
const WORKSPACE_NAME = "Acme Corp";

async function signUpOrSignIn(
	baseUrl: string,
	account: {
		readonly name: string;
		readonly email: string;
		readonly password: string;
	},
): Promise<string> {
	const signUp = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			origin: baseUrl,
		},
		body: JSON.stringify(account),
	});
	if (signUp.ok) {
		const data = (await signUp.json()) as { token?: string };
		if (data.token) return data.token;
	}
	const signIn = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			origin: baseUrl,
		},
		body: JSON.stringify({
			email: account.email,
			password: account.password,
		}),
	});
	if (!signIn.ok) {
		throw new Error(
			`Could not sign in ${account.email} (${signIn.status}): ${await signIn.text()}`,
		);
	}
	const data = (await signIn.json()) as { token?: string };
	if (!data.token) throw new Error(`Missing token for ${account.email}`);
	return data.token;
}

async function seedNotesProject(host: FixtureHost): Promise<void> {
	const notesRoot = resolve(import.meta.dirname, "../../../examples/notes");
	const { manifest } = generate(notesRoot);
	const catalog = buildCatalog(notesRoot, manifest);
	const model = buildModel(notesRoot);
	const fp = `${catalog.fingerprint.slice(0, 12)}-main`;
	const sha = "b2c3d4e5f6a10002";
	const repo = "acme/notes";
	const dir = "examples/notes";

	const config: ConfigDocument = {
		version: 5,
		environments: {
			production: {
				branch: "main",
				deploy: "on-push",
				provider: { aws: { region: "us-east-2" } },
				previews: { ttl: "3d", max: 4 },
			},
			staging: {
				branch: "staging",
				deploy: "manual",
				provider: { aws: { region: "us-east-2" } },
			},
		},
	};

	const existingRaw = await host.secrets.get(
		CONSOLE_RECORDS_PROJECT,
		PROJECTS.stage,
		PROJECTS.name,
	);
	const existing = existingRaw
		? (JSON.parse(existingRaw) as { name: string }[])
		: [];
	if (!existing.some((p) => p.name === "notes")) {
		existing.push({
			name: "notes",
			repository: repo,
			directory: dir,
			createdAt: "2026-09-03T11:20:00.000Z",
			lifecycle: ACTIVE_PROJECT,
		} as unknown as { name: string });
		await host.secrets.set(
			CONSOLE_RECORDS_PROJECT,
			PROJECTS.stage,
			PROJECTS.name,
			JSON.stringify(existing),
		);
	}

	await host.records.putConfig("notes", config);
	await host.records.putCatalog("notes", fp, { ...catalog, fingerprint: fp });
	await host.records.putModel?.("notes", fp, model);

	const db: ManagedInstance = {
		kind: "database",
		name: "Notes",
		owner: { kind: "environment", name: "production" },
		provider: { neon: { region: "aws-us-east-2" } },
		status: "ready",
		generation: "g1",
		source: "telos",
		createdAt: "2026-09-03T11:25:00.000Z",
		updatedAt: "2026-09-03T11:25:00.000Z",
	};
	await host.records.putResource("notes", db);

	const source = { project: "notes", repository: repo, directory: dir, sha };
	const inspectionId = createHash("sha256")
		.update(JSON.stringify(source))
		.digest("hex");
	await host.secrets.set(
		CONSOLE_RECORDS_PROJECT,
		"inspections",
		inspectionId,
		JSON.stringify({
			id: inspectionId,
			attempt: "seed",
			source,
			status: "succeeded",
			createdAt: "2026-09-03T11:30:00.000Z",
			finishedAt: "2026-09-03T11:30:20.000Z",
		}),
	);
	await host.secrets.set(
		"notes",
		REQUIREMENTS_STAGE,
		inspectionId,
		JSON.stringify({
			sha,
			catalog: {
				...catalog,
				fingerprint: fp,
				layout: catalog.layout ?? {
					kind: "monolith",
					runtimes: [{ name: "application", modules: ["notes"] }],
				},
			},
			protocol: WORKER_PROTOCOL,
		}),
	);

	const prodTarget = { kind: "environment", name: "production" } as const;
	const receipt: DeploymentReceipt = {
		version: 1,
		application: "notes",
		stage: "production",
		target: prodTarget,
		provider: "aws",
		deployedAt: "2026-09-03T12:00:00.000Z",
		catalogFingerprint: fp,
		runId: "seed-run-notes-prod",
		commit: sha,
		documentRevision: documentRevision(config),
		settingsRevision: deploymentSettingsRevision(config, prodTarget),
		runtimes: [
			{
				name: "application",
				url: "https://notes-api.demo.telos.dev",
				sha256: "b2c3d4e5f6a1",
			},
		],
		databases: [
			{
				name: "Notes",
				applied: ["0000_initial.sql"],
				resource: "Notes",
				generation: "g1",
				instance: {
					kind: "database" as const,
					name: "Notes",
					owner: prodTarget,
				},
			},
		],
		webApps: [],
		details: { region: "us-east-2" },
	};
	await putStoredReceipt(host.records, "notes", receipt);
}

async function main() {
	const stage = process.env.TELOS_SEED_STAGE ?? "dev";
	const region = process.env.TELOS_DEV_REGION ?? "us-east-2";
	const account = process.env.TELOS_DEV_ACCOUNT ?? "578209355937";
	const profile = process.env.TELOS_DEV_PROFILE ?? "purposa-sandbox";
	const bucket = process.env.TELOS_DEV_BUCKET ?? `telos-${account}-${region}`;
	const kmsAlias = process.env.TELOS_VAULT_KMS_KEY_ID ?? "alias/telos";

	process.env.AWS_PROFILE = profile;
	process.env.AWS_REGION = region;

	const host = awsHost({ account, region, profile, bucket, kmsAlias });
	const receipt = await host.records.getReceipt("console", stage);
	const baseUrl =
		process.env.TELOS_PUBLIC_URL ??
		receipt?.webApps[0]?.url?.replace(/\/$/u, "");
	if (!baseUrl) {
		throw new Error(
			`No deployed receipt found for console/${stage}. Deploy dev first.`,
		);
	}

	console.log(`Seeding live Console "${stage}" at ${baseUrl}...`);

	const ownerToken = await signUpOrSignIn(baseUrl, {
		name: "Ada Owner",
		email: OWNER_EMAIL,
		password: DEMO_PASSWORD,
	});
	const memberToken = await signUpOrSignIn(baseUrl, {
		name: "Grace Member",
		email: MEMBER_EMAIL,
		password: DEMO_PASSWORD,
	});

	const meRes = await fetch(`${baseUrl}/api/me`, {
		headers: { authorization: `Bearer ${ownerToken}` },
	});
	const me = (await meRes.json()) as {
		workspaces: readonly { id: string; slug: string; name: string }[];
	};
	let acme = me.workspaces.find((w) => w.slug === WORKSPACE_SLUG);
	if (!acme) {
		const createRes = await fetch(`${baseUrl}/api/workspaces`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${ownerToken}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ name: WORKSPACE_NAME, slug: WORKSPACE_SLUG }),
		});
		if (!createRes.ok) {
			throw new Error(
				`Failed to create workspace (${createRes.status}): ${await createRes.text()}`,
			);
		}
		const created = (await createRes.json()) as {
			workspace: { id: string; slug: string; name: string };
		};
		acme = created.workspace;
	}

	const membersRes = await fetch(`${baseUrl}/api/workspace/members`, {
		headers: {
			authorization: `Bearer ${ownerToken}`,
			"x-telos-workspace": acme.slug,
		},
	});
	const memberData = (await membersRes.json()) as {
		members: readonly { email: string }[];
		invitations: readonly { id: string; email: string }[];
	};
	if (!memberData.members.some((m) => m.email === MEMBER_EMAIL)) {
		const inviteRes = await fetch(`${baseUrl}/api/workspace/invitations`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${ownerToken}`,
				"x-telos-workspace": acme.slug,
				"content-type": "application/json",
			},
			body: JSON.stringify({ email: MEMBER_EMAIL, role: "member" }),
		});
		if (inviteRes.ok) {
			const { invitation } = (await inviteRes.json()) as {
				invitation: { id: string };
			};
			await fetch(`${baseUrl}/api/invitations/${invitation.id}/accept`, {
				method: "POST",
				headers: { authorization: `Bearer ${memberToken}` },
			});
		}
	}
	if (!memberData.invitations.some((i) => i.email === PENDING_EMAIL)) {
		await fetch(`${baseUrl}/api/workspace/invitations`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${ownerToken}`,
				"x-telos-workspace": acme.slug,
				"content-type": "application/json",
			},
			body: JSON.stringify({ email: PENDING_EMAIL, role: "admin" }),
		});
	}

	const committed = await readCommittedAccess(host, "console", {
		kind: "database",
		name: "Console",
		owner: { kind: "environment", name: stage },
	});
	const dbUrl = committed?.access?.url;
	if (!dbUrl) {
		throw new Error(`Could not read Console database access for ${stage}.`);
	}

	const conn = await openDeployedDatabase(dbUrl, schema);
	try {
		bindResource(databaseResourceKey("Console"), conn.db);
		bindResource(portResourceKey("Vault"), kmsVault(kmsAlias, region));
		bindResource(CLOCK_RESOURCE_KEY, new SystemClock());

		await withWorkspace(acme.id, async () => {
			const pgHost = withFixtures(postgresHost());
			console.log(`Seeding examples/shop into "${acme.name}" (${acme.id})...`);
			await populateDemoHost(pgHost);
			console.log(`Seeding examples/notes into "${acme.name}" (${acme.id})...`);
			await seedNotesProject(pgHost);
			await writeConnection(pgHost, {
				id: "aws-prod",
				provider: "aws",
				status: "verified",
				label: "AWS Production (Demo)",
				createdAt: "2026-09-01T08:07:00.000Z",
				verifiedAt: "2026-09-01T08:07:30.000Z",
				credential: {
					type: "assume-role",
					roleName: "telos-link-demo",
					roleArn: `arn:aws:iam::${account}:role/telos-link-demo`,
					externalId: "demo-external-id",
					region,
					accountId: account,
				},
			});
		});
	} finally {
		await conn.close();
	}

	console.log("\nSeeded dev Console successfully!");
	console.log(`  URL:       ${baseUrl}`);
	console.log(`  Workspace: ${WORKSPACE_NAME} (${WORKSPACE_SLUG})`);
	console.log(`  Owner:     ${OWNER_EMAIL} / ${DEMO_PASSWORD}`);
	console.log(`  Member:    ${MEMBER_EMAIL} / ${DEMO_PASSWORD}`);
	console.log("  Projects:  shop (examples/shop), notes (examples/notes)");
}

await main();
