import {
	createRootRoute,
	createRoute,
	createRouter,
	type ResolveParams,
	useMatches,
} from "@tanstack/react-router";
import { App } from "./App.tsx";
import { consoleHistory } from "./router.ts";
import {
	deviceRoute,
	environmentRoute,
	parse,
	previewRoute,
	projectRoute,
	pullRoute,
	type Route,
	workspaceRoute,
} from "./routes.ts";

function ConsoleRoot() {
	const route = useMatches({
		select: (matches) => {
			const context = matches.at(-1)?.context;
			return context && "consoleRoute" in context ? context.consoleRoute : undefined;
		},
	});
	return <App route={route ?? { page: "home" }} />;
}

const root = createRootRoute({ component: ConsoleRoot });

function page<const Path extends string>(
	path: Path,
	resolve: (
		params: ResolveParams<Path>,
		search: URLSearchParams,
		href: string,
	) => Route,
) {
	return createRoute({
		getParentRoute: () => root,
		path,
		beforeLoad: ({ params, location }) => ({
			consoleRoute: resolve(
				params as ResolveParams<Path>,
				new URLSearchParams(location.searchStr),
				location.publicHref,
			),
		}),
	});
}

const routeTree = root.addChildren([
	page("/", () => ({ page: "home" })),
	page("/projects", () => ({ page: "projects" })),
	page("/projects/$project/{-$tab}", ({ project, tab }) => projectRoute(project, tab)),
	page("/projects/$project/pulls/$number", ({ project, number }) => pullRoute(project, number)),
	page("/projects/$project/env/$environment/{-$tab}", ({ project, environment, tab }, search) =>
		environmentRoute(project, environment, tab, search.get("attempt")),
	),
	page("/projects/$project/env/$environment/previews/$preview/{-$tab}", ({ project, environment, preview, tab }) =>
		previewRoute(project, environment, preview, tab),
	),
	page("/new", () => ({ page: "new-project" })),
	page("/workspace/$section", ({ section }) => workspaceRoute(section)),
	page("/invite/$id", ({ id }) => ({ page: "invite", id })),
	page("/device", (_params, search) =>
		deviceRoute(search.get("user_code"), location.search),
	),
	page("/github/callback", () => ({ page: "github-callback" })),
	// Workspace prefixes and older URL aliases still reach the same pages.
	page("$", (_params, _search, href) => parse(href, location.search)),
]);

export function createConsoleRouter() {
	return createRouter({
		history: consoleHistory(),
		caseSensitive: true,
		routeTree,
		parseSearch: (search) =>
			Object.fromEntries(Array.from(new URLSearchParams(search)).reverse()),
		stringifySearch: (params) => {
			const search = new URLSearchParams();
			for (const [key, value] of Object.entries(params)) {
				if (value !== undefined) search.set(key, String(value));
			}
			const query = search.toString();
			return query ? `?${query}` : "";
		},
	});
}

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof createConsoleRouter>;
	}
}
