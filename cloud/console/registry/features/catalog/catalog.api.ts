import { api, fail, ok } from "telos/api";
import { authorize } from "~registry/access/authorize.ts";
import { type Catalog, normalizeCatalog } from "~registry/domain/catalog.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";

/** What the project's code declared at one build, as the CLI recorded it. */
export const getCatalog = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/catalogs/:fingerprint",
		errors: { unauthorized: 401, forbidden: 403, catalogNotFound: 404 },
	},
	async (input: { readonly project: string; readonly fingerprint: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const catalog = await hostPort.records.getCatalog(
			input.project,
			input.fingerprint,
		);
		if (!catalog)
			return fail(
				"catalogNotFound",
				`No catalog ${input.fingerprint} for ${input.project}`,
			);
		return ok({ catalog: normalizeCatalog(catalog as Catalog) });
	},
);
