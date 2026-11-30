import { api, fail, ok } from "telos/api";
import { authorize } from "~registry/access/authorize.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { probe } from "~registry/ports/probe/probe.port.ts";

export type HealthCheck = {
	readonly kind: "runtime" | "webApp";
	readonly name: string;
	readonly url: string;
	readonly ok: boolean;
	readonly detail: string;
};

/** Ask every runtime and web app URL in the environment's current receipt whether it answers. */
export const environmentHealth = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/environments/:environment/health",
		errors: { unauthorized: 401, forbidden: 403, noCurrentDeploy: 404 },
	},
	async (input: { readonly project: string; readonly environment: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const receipt = await hostPort.records.getReceipt(
			input.project,
			input.environment,
		);
		if (!receipt)
			return fail(
				"noCurrentDeploy",
				`${input.environment} of ${input.project} has no current deploy`,
			);
		const targets: { kind: HealthCheck["kind"]; name: string; url: string }[] =
			[
				...receipt.runtimes.flatMap((r) =>
					r.url
						? [
								{
									kind: "runtime" as const,
									name: r.name,
									url: `${r.url.replace(/\/$/u, "")}/__telos/health`,
								},
							]
						: [],
				),
				...receipt.webApps.flatMap((w) =>
					w.url ? [{ kind: "webApp" as const, name: w.name, url: w.url }] : [],
				),
			];
		const checks: HealthCheck[] = await Promise.all(
			targets.map(async (target) => ({
				...target,
				...(await probe.get(target.url)),
			})),
		);
		return ok({
			checks: checks.map(({ kind, name, url, ok: healthy, detail }) => ({
				kind,
				name,
				url,
				ok: healthy,
				detail,
			})),
		});
	},
);
