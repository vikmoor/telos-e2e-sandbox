import { api, fail, ok } from "telos/api";
import type { ConfigDocument, EnvironmentSpec } from "telos/platform";
import { authorize } from "~registry/access/authorize.ts";
import { validName } from "~registry/domain/names.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";
import { project } from "../projects/projects.ts";
import { readDocument } from "./documents.ts";
import { documentRevision, saveSettings } from "./settings.ts";

export const getConfig = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/config",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: { readonly project: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const stored = await hostPort.records.getConfig(input.project);
		const { config, problems } = await readDocument(input.project);
		return ok({ config, problems, revision: documentRevision(stored) });
	},
);

export const putConfig = api(
	{
		mode: "command",
		expose: true,
		method: "PUT",
		path: "/projects/:project/config",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			invalidName: 422,
			invalidConfig: 422,
			conflict: 409,
			notLinked: 422,
		},
	},
	async (input: {
		readonly project: string;
		readonly config: ConfigDocument;
		readonly revision: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const name = validName(input.project);
		if (!name.ok) return name;
		if (!(await project(name.value))?.repository)
			return fail("notLinked", "Connect this project to GitHub first.");
		return saveSettings(name.value, input.config, input.revision);
	},
);

/** One environment edit; callers never merge and replace the whole project document. */
export const saveEnvironment = api(
	{
		mode: "command",
		expose: true,
		method: "PUT",
		path: "/projects/:project/environments/:environment",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			invalidName: 422,
			invalidConfig: 422,
			conflict: 409,
			notLinked: 422,
		},
	},
	async (input: {
		readonly project: string;
		readonly environment: string;
		readonly spec: EnvironmentSpec;
		readonly revision: string;
		readonly create?: boolean;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const name = validName(input.environment);
		if (!name.ok) return name;
		if (!(await project(input.project))?.repository)
			return fail("notLinked", "Connect this project to GitHub first.");
		const { config } = await readDocument(input.project);
		if (input.create && config?.environments[name.value])
			return fail("conflict", "An environment with this name already exists.");
		return saveSettings(
			input.project,
			{
				version: 5,
				...config,
				environments: { ...config?.environments, [name.value]: input.spec },
			},
			input.revision,
		);
	},
);

export const removeEnvironmentConfiguration = api(
	{
		mode: "command",
		expose: true,
		method: "DELETE",
		path: "/projects/:project/environments/:environment/config",
		errors: {
			unauthorized: 401,
			forbidden: 403,
			invalidConfig: 422,
			conflict: 409,
		},
	},
	async (input: {
		readonly project: string;
		readonly environment: string;
		readonly revision: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const { config } = await readDocument(input.project);
		const environments = { ...config?.environments };
		delete environments[input.environment];
		return saveSettings(
			input.project,
			{ version: 5, ...config, environments },
			input.revision,
		);
	},
);
