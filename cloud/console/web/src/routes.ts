import { pullRequestNumber } from "telos/platform/targets";

/**
 * Hash routes. Supports optional `#/w/:workspaceSlug/...` prefixes alongside
 * workspace-relative routes (`#/projects/...`, `#/workspace/connections`,
 * `#/workspace/settings`, `#/invite/:id`, `#/device`).
 */
export type Route =
	| { readonly page: "projects" }
	| { readonly page: "pull"; readonly project: string; readonly number: number }
	| { readonly page: "home" }
	| { readonly page: "new-project" }
	| { readonly page: "project"; readonly project: string; readonly tab: string }
	| {
			readonly page: "environment";
			readonly project: string;
			readonly environment: string;
			readonly tab: string;
			readonly attemptId?: string;
	  }
	| {
			readonly page: "preview";
			readonly project: string;
			readonly environment: string;
			readonly preview: string;
			readonly tab: string;
	  }
	| { readonly page: "connections"; readonly section: string }
	| { readonly page: "workspace-settings" }
	| { readonly page: "invite"; readonly id: string }
	| { readonly page: "device"; readonly userCode?: string }
	| { readonly page: "github-callback" };

const ENVIRONMENT_TABS = [
	"overview",
	"domain",
	"deploys",
	"previews",
	"secrets",
	"settings",
];
const PREVIEW_TABS = ["overview", "domain", "deploys", "secrets"];
const PROJECT_TABS = ["environments", "deploys", "pulls", "settings", "open"];

/** Earlier tab and section names still resolve. */
const PROJECT_ALIASES: Record<string, string> = {
	home: "environments",
	stages: "environments",
	previews: "environments",
	activity: "deploys",
	config: "settings",
	"new-environment": "new-environment",
};
const ENVIRONMENT_ALIASES: Record<string, string> = {
	deployments: "deploys",
	resources: "overview",
};
const SECTIONS: Record<string, string> = {
	accounts: "connections",
	connections: "connections",
	integrations: "connections",
	github: "git",
	git: "git",
};

const tabOf = (
	raw: string | undefined,
	known: readonly string[],
	aliases: Record<string, string>,
	fallback: string,
): string => {
	if (!raw) return fallback;
	const name = aliases[raw] ?? raw;
	return known.includes(name) || name === "new-environment" ? name : fallback;
};

export const projectRoute = (project: string, tab?: string): Route => ({
	page: "project",
	project,
	tab: tabOf(tab, PROJECT_TABS, PROJECT_ALIASES, "environments"),
});

export function pullRoute(project: string, number: string): Route {
	return /^[1-9][0-9]*$/.test(number)
		? { page: "pull", project, number: Number(number) }
		: projectRoute(project, "pulls");
}

export function environmentRoute(
	project: string,
	environment: string,
	rawTab: string | undefined,
	attemptId: string | null,
): Route {
	const number = pullRequestNumber(environment);
	if (number !== undefined) return { page: "pull", project, number };
	const tab = tabOf(rawTab, ENVIRONMENT_TABS, ENVIRONMENT_ALIASES, "overview");
	return {
		page: "environment",
		project,
		environment,
		tab,
		...(tab === "deploys" && attemptId ? { attemptId } : {}),
	};
}

export function previewRoute(
	project: string,
	environment: string,
	preview: string,
	tab?: string,
): Route {
	const number = pullRequestNumber(preview) ?? pullRequestNumber(environment);
	return number === undefined
		? {
				page: "preview",
				project,
				environment,
				preview,
				tab: tabOf(tab, PREVIEW_TABS, ENVIRONMENT_ALIASES, "overview"),
			}
		: { page: "pull", project, number };
}

export function workspaceRoute(section?: string): Route {
	return section === "settings"
		? { page: "workspace-settings" }
		: connectionRoute(section);
}

const connectionRoute = (section?: string): Route => ({
	page: "connections",
	section: SECTIONS[section ?? ""] ?? "connections",
});

export function deviceRoute(code: string | null, outerSearch?: string): Route {
	const userCode = code ?? new URLSearchParams(outerSearch).get("user_code");
	return { page: "device", ...(userCode ? { userCode } : {}) };
}

function hashParts(hash: string): [string[], URLSearchParams] {
	const [path, query] = hash.replace(/^#\/?/u, "").split("?", 2);
	const parts = (path ?? "")
		.split("/")
		.filter(Boolean)
		.map((segment) => {
			try {
				return decodeURIComponent(segment);
			} catch {
				return segment;
			}
		});
	return [parts, new URLSearchParams(query)];
}

/** Extract workspace slug from `#/w/:slug/...` if present. */
export function workspaceSlugFromHash(hash: string): string | null {
	const [parts] = hashParts(hash);
	return parts[0] === "w" && parts[1] ? parts[1] : null;
}

/** Resolve earlier URL shapes, including workspace-prefixed bookmarks. */
export function parse(hash: string, outerSearch?: string): Route {
	const [parts, search] = hashParts(hash);
	const [head, project, kind, environment, sub, name, last] =
		parts[0] === "w" && parts[1] ? parts.slice(2) : parts;
	if (head === "invite" && project) return { page: "invite", id: project };
	if (head === "device")
		return deviceRoute(search.get("user_code"), outerSearch);
	if ((head === "apps" || head === "projects") && project) {
		if (kind === "pulls" && environment && /^[1-9][0-9]*$/.test(environment))
			return pullRoute(project, environment);
		const previewNumber = name ? pullRequestNumber(name) : undefined;
		if (sub === "previews" && previewNumber !== undefined)
			return { page: "pull", project, number: previewNumber };
		if (
			(kind === "env" || kind === "stages" || kind === "environments") &&
			environment
		) {
			if (sub === "previews" && name)
				return previewRoute(project, environment, name, last);
			return environmentRoute(project, environment, sub, search.get("attempt"));
		}
		return projectRoute(project, kind);
	}
	if (head === "new") return { page: "new-project" };
	if (head === "workspace") return workspaceRoute(project);
	if (head === "settings" || head === "connections")
		return connectionRoute(project);
	if (head === "github" && project === "callback")
		return { page: "github-callback" };
	return { page: head ? "projects" : "home" };
}

const segment = encodeURIComponent;

export const href = {
	projects: () => "#/projects",
	pull: (project: string, number: number) =>
		`#/projects/${segment(project)}/pulls/${number}`,
	newProject: () => "#/new",
	project: (project: string, tab = "environments") =>
		`#/projects/${segment(project)}${tab === "environments" ? "" : `/${tab}`}`,
	openProject: (project: string) => `#/projects/${segment(project)}/open`,
	environment: (project: string, environment: string, tab = "overview") =>
		`#/projects/${segment(project)}/env/${segment(environment)}${tab === "overview" ? "" : `/${tab}`}`,
	deploymentAttempt: (project: string, environment: string, id: string) =>
		`#/projects/${segment(project)}/env/${segment(environment)}/deploys?attempt=${segment(id)}`,
	preview: (
		project: string,
		environment: string,
		preview: string,
		tab = "overview",
	) =>
		pullRequestNumber(preview) !== undefined
			? `#/projects/${segment(project)}/pulls/${pullRequestNumber(preview)}`
			: `#/projects/${segment(project)}/env/${segment(environment)}/previews/${segment(preview)}${tab === "overview" ? "" : `/${tab}`}`,
	connections: (section = "connections") => `#/workspace/${section}`,
	workspaceSettings: () => "#/workspace/settings",
	invite: (id: string) => `#/invite/${segment(id)}`,
};
