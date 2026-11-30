import { api, ok } from "telos/api";
import { clock } from "telos/clock";
import type { HostCheck } from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import { awsAccess } from "~registry/ports/aws/aws.port.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";

/** The built-in host is informational, never a removable provider connection. */
export const workspaceAws = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/workspace/aws",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async () => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const workspace = awsAccess.workspace();
		if (!workspace) return ok({ workspace: null });
		let roleArn: string | null = null;
		const checks: HostCheck[] = [];
		try {
			const identity = await awsAccess.identity();
			roleArn = identity.roleArn;
			checks.push({
				name: "Console identity",
				ok: identity.account === workspace.account,
				detail:
					identity.account === workspace.account
						? identity.roleArn
						: `Console credentials belong to ${identity.account}; expected ${workspace.account}.`,
			});
		} catch {
			checks.push({
				name: "Console identity",
				ok: false,
				detail:
					"Could not verify the console’s AWS credentials. Check its IAM role and try again.",
			});
		}
		try {
			checks.push(...(await hostPort.check()));
		} catch {
			checks.push({
				name: "Workspace storage",
				ok: false,
				detail: "Could not check workspace storage. Try again.",
			});
		}
		return ok({
			workspace: {
				...workspace,
				roleArn,
				checks,
				checkedAt: clock.iso(),
				status: checks.every((check) => check.ok)
					? ("healthy" as const)
					: ("failed" as const),
			},
		});
	},
);
