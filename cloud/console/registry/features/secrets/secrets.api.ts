import { api, fail, ok } from "telos/api";
import {
	isConnectionKey,
	PROJECT_SECRETS_STAGE,
	WORKSPACE_CONNECTIONS,
} from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import { validName, validSecretName } from "~registry/domain/names.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";

/** The names of an environment's (or preview's) own secrets. Values stay on the host; connection records are not secrets. */
export const listSecrets = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/environments/:environment/secrets",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: { readonly project: string; readonly environment: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const names = await hostPort.secrets.list(input.project, input.environment);
		return ok({
			secrets: names
				.filter((name) => !isConnectionKey(name))
				.map((name) => ({ name })),
		});
	},
);

export const setSecret = api(
	{
		mode: "command",
		expose: true,
		method: "PUT",
		path: "/projects/:project/environments/:environment/secrets/:name",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			invalidName: 422,
			emptyValue: 422,
		},
	},
	async (input: {
		readonly project: string;
		readonly environment: string;
		readonly name: string;
		readonly value: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const project = validName(input.project);
		if (!project.ok) return project;
		const environment = validName(input.environment);
		if (!environment.ok) return environment;
		const name = validSecretName(input.name);
		if (!name.ok) return name;
		if (input.value === "")
			return fail("emptyValue", "Refusing to store an empty value");
		await hostPort.secrets.set(
			project.value,
			environment.value,
			name.value,
			input.value,
		);
		return ok(undefined);
	},
);

export const unsetSecret = api(
	{
		mode: "command",
		expose: true,
		method: "DELETE",
		path: "/projects/:project/environments/:environment/secrets/:name",
		errors: { unauthorized: 401, forbidden: 403, invalidName: 422 },
	},
	async (input: {
		readonly project: string;
		readonly environment: string;
		readonly name: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const name = validSecretName(input.name);
		if (!name.ok) return name;
		await hostPort.secrets.unset(input.project, input.environment, name.value);
		return ok(undefined);
	},
);

/** Secrets every project may read by name, kept once for the workspace: anything a provider or application code wants that is not a connection. */
export const listSharedSecrets = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/secrets",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async () => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const names = await hostPort.secrets.list(
			WORKSPACE_CONNECTIONS.project,
			WORKSPACE_CONNECTIONS.stage,
		);
		return ok({
			secrets: names
				.filter((name) => !isConnectionKey(name) && name !== "ConnectionsIndex")
				.map((name) => ({ name })),
		});
	},
);

export const setSharedSecret = api(
	{
		mode: "command",
		expose: true,
		method: "PUT",
		path: "/secrets/:name",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			invalidName: 422,
			emptyValue: 422,
		},
	},
	async (input: { readonly name: string; readonly value: string }) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const name = validSecretName(input.name);
		if (!name.ok) return name;
		if (input.value === "")
			return fail("emptyValue", "Refusing to store an empty value");
		await hostPort.secrets.set(
			WORKSPACE_CONNECTIONS.project,
			WORKSPACE_CONNECTIONS.stage,
			name.value,
			input.value,
		);
		return ok(undefined);
	},
);

export const unsetSharedSecret = api(
	{
		mode: "command",
		expose: true,
		method: "DELETE",
		path: "/secrets/:name",
		errors: { unauthorized: 401, forbidden: 403, invalidName: 422 },
	},
	async (input: { readonly name: string }) => {
		const auth = await authorize("admin");
		if (!auth.ok) return auth;
		const name = validSecretName(input.name);
		if (!name.ok) return name;
		await hostPort.secrets.unset(
			WORKSPACE_CONNECTIONS.project,
			WORKSPACE_CONNECTIONS.stage,
			name.value,
		);
		return ok(undefined);
	},
);

/**
 * Secrets every environment of one project reads when it has no value of
 * its own: set once for the project rather than once per environment.
 */
export const listProjectSecrets = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/secrets",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: { readonly project: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const names = await hostPort.secrets.list(
			input.project,
			PROJECT_SECRETS_STAGE,
		);
		return ok({ secrets: names.map((name) => ({ name })) });
	},
);

export const setProjectSecret = api(
	{
		mode: "command",
		expose: true,
		method: "PUT",
		path: "/projects/:project/secrets/:name",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			invalidName: 422,
			emptyValue: 422,
		},
	},
	async (input: {
		readonly project: string;
		readonly name: string;
		readonly value: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const project = validName(input.project);
		if (!project.ok) return project;
		const name = validSecretName(input.name);
		if (!name.ok) return name;
		if (input.value === "")
			return fail("emptyValue", "Refusing to store an empty value");
		await hostPort.secrets.set(
			project.value,
			PROJECT_SECRETS_STAGE,
			name.value,
			input.value,
		);
		return ok(undefined);
	},
);

export const unsetProjectSecret = api(
	{
		mode: "command",
		expose: true,
		method: "DELETE",
		path: "/projects/:project/secrets/:name",
		errors: { unauthorized: 401, forbidden: 403, invalidName: 422 },
	},
	async (input: { readonly project: string; readonly name: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const name = validSecretName(input.name);
		if (!name.ok) return name;
		await hostPort.secrets.unset(
			input.project,
			PROJECT_SECRETS_STAGE,
			name.value,
		);
		return ok(undefined);
	},
);
