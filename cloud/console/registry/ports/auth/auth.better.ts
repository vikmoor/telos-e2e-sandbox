import { createHash, randomBytes, randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import {
	bearer,
	deviceAuthorization,
	organization as organizationPlugin,
} from "better-auth/plugins";
import { and, eq } from "drizzle-orm";
import { clock } from "telos/clock";
import { fail, ok } from "telos/support";
import { consoleSessionKey } from "~registry/access/secrets.ts";
import {
	DEFAULT_WORKSPACE_ID,
	type WorkspaceRole,
} from "~registry/access/workspace-context.ts";
import { consoleDb } from "~registry/database/console.database.ts";
import {
	account,
	invitation,
	member,
	organization,
	schema,
	session,
	user,
	workspaceSettings,
} from "~registry/database/schema/index.ts";
import type {
	AuthenticatedSession,
	AuthService,
	ResolvedWorkspace,
	WorkspaceInvitationView,
	WorkspaceMemberView,
	WorkspaceSummary,
} from "./auth.port.ts";

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function nowDate(): Date {
	try {
		return clock.now();
	} catch {
		return new Date();
	}
}

function nowIso(): string {
	return nowDate().toISOString();
}

function deriveAuthSecret(): string {
	let raw = "telos-console-local-dev-secret-change-me";
	try {
		raw = consoleSessionKey();
	} catch {
		// Fallback when secret is not yet bound.
	}
	if (raw.length >= 32) return raw;
	return createHash("sha256").update(`telos-better-auth:${raw}`).digest("hex");
}

function normalizeRole(role: string | null | undefined): WorkspaceRole {
	if (role === "owner" || role === "admin" || role === "member") return role;
	return "member";
}

function slugify(input: string): string {
	const cleaned = input
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 36);
	return cleaned || "workspace";
}

function githubOAuthConfig() {
	const clientId = process.env.TELOS_GITHUB_CLIENT_ID?.trim();
	const clientSecret = process.env.TELOS_GITHUB_CLIENT_SECRET?.trim();
	if (!clientId || !clientSecret) return undefined;
	const publicUrl = process.env.TELOS_PUBLIC_URL?.replace(/\/$/u, "");
	return {
		clientId,
		clientSecret,
		...(publicUrl
			? { redirectURI: `${publicUrl}/api/auth/callback/github` }
			: {}),
	};
}

async function ensurePersonalWorkspace(createdUser: {
	readonly id: string;
	readonly name: string;
	readonly email: string;
}): Promise<void> {
	const existing = await consoleDb
		.select({ id: member.id })
		.from(member)
		.where(eq(member.userId, createdUser.id))
		.limit(1);
	if (existing.length > 0) return;

	const base = slugify(
		createdUser.name || createdUser.email.split("@")[0] || "personal",
	);
	let slug = base;
	for (let attempt = 0; attempt < 5; attempt++) {
		const [clash] = await consoleDb
			.select({ id: organization.id })
			.from(organization)
			.where(eq(organization.slug, slug))
			.limit(1);
		if (!clash) break;
		slug = `${base}-${randomBytes(3).toString("hex")}`;
	}
	const orgId = `ws_${randomBytes(12).toString("hex")}`;
	const now = nowDate();
	const iso = now.toISOString();
	await consoleDb.insert(organization).values({
		id: orgId,
		name: `${createdUser.name || createdUser.email.split("@")[0]}'s Workspace`,
		slug,
		createdAt: now,
	});
	await consoleDb.insert(member).values({
		id: randomUUID(),
		organizationId: orgId,
		userId: createdUser.id,
		role: "owner",
		createdAt: now,
	});
	await consoleDb
		.insert(workspaceSettings)
		.values({
			workspaceId: orgId,
			stateBackend: "telos_managed",
			awsHostConnectionId: null,
			executorKind: "aws_codebuild",
			createdAt: iso,
			updatedAt: iso,
		})
		.onConflictDoNothing();
}

export function betterAuthService(): AuthService {
	let cachedAuth: ReturnType<typeof createAuthInstance> | undefined;

	function createAuthInstance() {
		const gh = githubOAuthConfig();
		const publicUrl = process.env.TELOS_PUBLIC_URL?.replace(/\/$/u, "");
		return betterAuth({
			database: drizzleAdapter(consoleDb, {
				provider: "pg",
				schema,
			}),
			secret: deriveAuthSecret(),
			basePath: "/auth",
			...(publicUrl ? { baseURL: publicUrl } : {}),
			trustedOrigins: [
				"http://localhost:5174",
				"http://localhost:3000",
				"http://localhost:4100",
				"http://127.0.0.1:5174",
				"http://telos.test",
				...(process.env.TELOS_ALLOW_CLOUDFRONT_ORIGINS === "1"
					? ["https://*.cloudfront.net"]
					: []),
				...(publicUrl ? [publicUrl] : []),
			],
			emailAndPassword: {
				enabled: true,
			},
			...(gh ? { socialProviders: { github: gh } } : {}),
			plugins: [
				organizationPlugin(),
				deviceAuthorization({
					verificationUri: "/#/device",
				}),
				bearer(),
			],
			databaseHooks: {
				user: {
					create: {
						after: async (created) => {
							await ensurePersonalWorkspace({
								id: created.id,
								name: created.name,
								email: created.email,
							});
						},
					},
				},
			},
		});
	}

	const getAuth = () => {
		if (!cachedAuth) cachedAuth = createAuthInstance();
		return cachedAuth;
	};

	return {
		async handle(request: Request): Promise<Response> {
			return getAuth().handler(request);
		},

		async getSession(headers: Headers): Promise<AuthenticatedSession | null> {
			const result = await getAuth().api.getSession({ headers });
			if (!result?.user || !result?.session) return null;
			return {
				user: {
					id: result.user.id,
					email: result.user.email,
					name: result.user.name,
					image: result.user.image ?? null,
				},
				sessionId: result.session.id,
				activeOrganizationId:
					(
						result.session as {
							readonly activeOrganizationId?: string | null;
						}
					).activeOrganizationId ?? null,
				expiresAt:
					result.session.expiresAt instanceof Date
						? result.session.expiresAt.toISOString()
						: String(result.session.expiresAt),
			};
		},

		async listUserWorkspaces(
			userId: string,
		): Promise<readonly WorkspaceSummary[]> {
			const rows = await consoleDb
				.select({
					id: organization.id,
					name: organization.name,
					slug: organization.slug,
					role: member.role,
					createdAt: organization.createdAt,
				})
				.from(member)
				.innerJoin(organization, eq(member.organizationId, organization.id))
				.where(eq(member.userId, userId));
			return rows
				.map((row) => ({
					id: row.id,
					name: row.name,
					slug: row.slug,
					role: normalizeRole(row.role),
					createdAt:
						row.createdAt instanceof Date
							? row.createdAt.toISOString()
							: String(row.createdAt),
				}))
				.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
		},

		async resolveWorkspace(
			userId: string,
			activeOrganizationId: string | null,
			requestedWorkspace?: string | null,
		): Promise<ResolvedWorkspace | null> {
			const workspaces = await this.listUserWorkspaces(userId);
			if (requestedWorkspace && requestedWorkspace.trim() !== "") {
				const target = requestedWorkspace.trim();
				return (
					workspaces.find((w) => w.id === target || w.slug === target) ?? null
				);
			}
			if (activeOrganizationId) {
				const active = workspaces.find((w) => w.id === activeOrganizationId);
				if (active) return active;
			}
			return workspaces[0] ?? null;
		},

		async createWorkspace(userId, input) {
			const name = input.name.trim();
			const slug = input.slug.trim().toLowerCase();
			if (!name || name.length > 80)
				return fail("invalidName", "Workspace name must be 1–80 characters.");
			if (!SLUG_RE.test(slug))
				return fail(
					"invalidName",
					"Workspace slug must be lowercase letters, numbers, and hyphens.",
				);
			const [existing] = await consoleDb
				.select({ id: organization.id })
				.from(organization)
				.where(eq(organization.slug, slug))
				.limit(1);
			if (existing)
				return fail("exists", `Workspace slug "${slug}" is already taken.`);
			const id = `ws_${randomBytes(12).toString("hex")}`;
			const now = nowDate();
			const iso = now.toISOString();
			await consoleDb.insert(organization).values({
				id,
				name,
				slug,
				createdAt: now,
			});
			await consoleDb.insert(member).values({
				id: randomUUID(),
				organizationId: id,
				userId,
				role: "owner",
				createdAt: now,
			});
			await consoleDb
				.insert(workspaceSettings)
				.values({
					workspaceId: id,
					stateBackend: "telos_managed",
					awsHostConnectionId: null,
					executorKind: "aws_codebuild",
					createdAt: iso,
					updatedAt: iso,
				})
				.onConflictDoNothing();
			return ok({
				id,
				name,
				slug,
				role: "owner" as const,
				createdAt: iso,
			});
		},

		async deleteWorkspace(workspaceId: string): Promise<void> {
			await consoleDb
				.delete(organization)
				.where(eq(organization.id, workspaceId));
		},

		async listMembers(
			workspaceId: string,
		): Promise<readonly WorkspaceMemberView[]> {
			const rows = await consoleDb
				.select({
					id: member.id,
					userId: member.userId,
					role: member.role,
					createdAt: member.createdAt,
					email: user.email,
					name: user.name,
					image: user.image,
				})
				.from(member)
				.innerJoin(user, eq(member.userId, user.id))
				.where(eq(member.organizationId, workspaceId));
			return rows.map((row) => ({
				id: row.id,
				userId: row.userId,
				email: row.email,
				name: row.name,
				image: row.image ?? null,
				role: normalizeRole(row.role),
				createdAt:
					row.createdAt instanceof Date
						? row.createdAt.toISOString()
						: String(row.createdAt),
			}));
		},

		async listInvitations(
			workspaceId: string,
		): Promise<readonly WorkspaceInvitationView[]> {
			const rows = await consoleDb
				.select()
				.from(invitation)
				.where(eq(invitation.organizationId, workspaceId));
			return rows
				.filter((row) => row.status === "pending")
				.map((row) => ({
					id: row.id,
					organizationId: row.organizationId,
					email: row.email,
					role: normalizeRole(row.role),
					status: row.status,
					expiresAt:
						row.expiresAt instanceof Date
							? row.expiresAt.toISOString()
							: String(row.expiresAt),
					createdAt:
						row.createdAt instanceof Date
							? row.createdAt.toISOString()
							: String(row.createdAt),
					inviterId: row.inviterId,
				}));
		},

		async createInvitation(input): Promise<WorkspaceInvitationView> {
			const id = `inv_${randomBytes(16).toString("hex")}`;
			const now = nowDate();
			const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);
			const email = input.email.trim().toLowerCase();
			await consoleDb.insert(invitation).values({
				id,
				organizationId: input.workspaceId,
				email,
				role: input.role,
				status: "pending",
				expiresAt,
				createdAt: now,
				inviterId: input.inviterId,
			});
			return {
				id,
				organizationId: input.workspaceId,
				email,
				role: input.role,
				status: "pending",
				expiresAt: expiresAt.toISOString(),
				createdAt: now.toISOString(),
				inviterId: input.inviterId,
			};
		},

		async getInvitation(id: string) {
			const [row] = await consoleDb
				.select({
					id: invitation.id,
					organizationId: invitation.organizationId,
					email: invitation.email,
					role: invitation.role,
					status: invitation.status,
					expiresAt: invitation.expiresAt,
					createdAt: invitation.createdAt,
					inviterId: invitation.inviterId,
					workspaceName: organization.name,
					workspaceSlug: organization.slug,
				})
				.from(invitation)
				.innerJoin(organization, eq(invitation.organizationId, organization.id))
				.where(eq(invitation.id, id))
				.limit(1);
			if (!row) return null;
			return {
				id: row.id,
				organizationId: row.organizationId,
				email: row.email,
				role: normalizeRole(row.role),
				status: row.status,
				expiresAt:
					row.expiresAt instanceof Date
						? row.expiresAt.toISOString()
						: String(row.expiresAt),
				createdAt:
					row.createdAt instanceof Date
						? row.createdAt.toISOString()
						: String(row.createdAt),
				inviterId: row.inviterId,
				workspaceName: row.workspaceName,
				workspaceSlug: row.workspaceSlug,
			};
		},

		async acceptInvitation(id, userId, userEmail) {
			const invite = await this.getInvitation(id);
			if (!invite || invite.status !== "pending")
				return fail("notFound", "Invitation not found or already used.");
			if (Date.parse(invite.expiresAt) <= nowDate().getTime())
				return fail("expired", "This invitation has expired.");
			if (invite.email.toLowerCase() !== userEmail.trim().toLowerCase())
				return fail(
					"mismatch",
					`This invitation was sent to ${invite.email}, not ${userEmail}.`,
				);
			const now = nowDate();
			await consoleDb
				.insert(member)
				.values({
					id: randomUUID(),
					organizationId: invite.organizationId,
					userId,
					role: invite.role,
					createdAt: now,
				})
				.onConflictDoNothing();
			await consoleDb
				.update(invitation)
				.set({ status: "accepted" })
				.where(eq(invitation.id, id));
			return ok({
				workspaceId: invite.organizationId,
				workspaceSlug: invite.workspaceSlug,
			});
		},

		async revokeInvitation(workspaceId, invitationId) {
			const updated = await consoleDb
				.update(invitation)
				.set({ status: "canceled" })
				.where(
					and(
						eq(invitation.id, invitationId),
						eq(invitation.organizationId, workspaceId),
					),
				)
				.returning({ id: invitation.id });
			return updated.length > 0;
		},

		async updateMemberRole(workspaceId, memberId, role) {
			const updated = await consoleDb
				.update(member)
				.set({ role })
				.where(
					and(eq(member.id, memberId), eq(member.organizationId, workspaceId)),
				)
				.returning({ id: member.id });
			return updated.length > 0;
		},

		async removeMember(workspaceId, memberId) {
			const members = await consoleDb
				.select()
				.from(member)
				.where(eq(member.organizationId, workspaceId));
			const target = members.find((m) => m.id === memberId);
			if (!target) return ok(false);
			if (
				target.role === "owner" &&
				members.filter((m) => m.role === "owner").length <= 1
			) {
				return fail(
					"lastOwner",
					"Cannot remove the last owner of a workspace.",
				);
			}
			const deleted = await consoleDb
				.delete(member)
				.where(
					and(eq(member.id, memberId), eq(member.organizationId, workspaceId)),
				)
				.returning({ id: member.id });
			return ok(deleted.length > 0);
		},

		async getUserGitHubAccessToken(userId: string) {
			const [row] = await consoleDb
				.select({ accessToken: account.accessToken })
				.from(account)
				.where(
					and(eq(account.userId, userId), eq(account.providerId, "github")),
				)
				.limit(1);
			return row?.accessToken ?? undefined;
		},

		githubOAuthEnabled() {
			return Boolean(githubOAuthConfig());
		},

		async seedTestSession(input = {}) {
			const now = new Date();
			const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
			const userId = input.userId ?? "test-user-default";
			const email = input.email ?? `${userId}@telos.test`;
			const name = input.name ?? "Test User";
			const workspaceId = input.workspaceId ?? DEFAULT_WORKSPACE_ID;
			const workspaceSlug = input.workspaceSlug ?? workspaceId;
			const workspaceName = input.workspaceName ?? "Test Workspace";
			const role = input.role ?? "owner";
			const token =
				input.token ?? `test_tok_${randomBytes(16).toString("hex")}`;

			await consoleDb
				.insert(user)
				.values({
					id: userId,
					name,
					email,
					emailVerified: true,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoNothing();

			await consoleDb
				.insert(organization)
				.values({
					id: workspaceId,
					name: workspaceName,
					slug: workspaceSlug,
					createdAt: now,
				})
				.onConflictDoNothing();

			await consoleDb
				.insert(member)
				.values({
					id: `mem_${userId}_${workspaceId}`,
					organizationId: workspaceId,
					userId,
					role,
					createdAt: now,
				})
				.onConflictDoNothing();

			await consoleDb
				.insert(workspaceSettings)
				.values({
					workspaceId,
					stateBackend: "telos_managed",
					awsHostConnectionId: null,
					executorKind: "aws_codebuild",
					createdAt: nowIso(),
					updatedAt: nowIso(),
				})
				.onConflictDoNothing();

			await consoleDb
				.insert(session)
				.values({
					id: `sess_${randomBytes(12).toString("hex")}`,
					token,
					userId,
					activeOrganizationId: workspaceId,
					expiresAt,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoNothing();

			return { token, userId, workspaceId, workspaceSlug };
		},
	};
}
