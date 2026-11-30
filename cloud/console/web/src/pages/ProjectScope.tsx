import { useEffect } from "react";
import { registry } from "~telos/browser";
import { href, navigateHash, type Route } from "../router.ts";
import { useLoad } from "../ui.tsx";

export function ProjectScope({
	route,
}: {
	readonly route: Extract<Route, { readonly project: string }>;
}) {
	const [projects] = useLoad(() => registry.listProjects(), [route.page]);
	const projectTab =
		route.page === "pull"
			? "pulls"
			: route.page === "project" && route.tab !== "new-environment"
				? route.tab
				: undefined;
	return (
		<div className="project-scope" role="group" aria-label="Current scope">
			<ScopeSelect
				label="Project"
				value={route.project}
				options={projects.state === "ready" ? projects.value.projects : []}
				link={(name) => href.project(name, projectTab)}
			/>
			<span className="project-scope-divider" aria-hidden="true" />
			{"environment" in route ? (
				<EnvironmentScope
					key={route.project}
					project={route.project}
					name={route.environment}
					tab={route.page === "preview" ? "previews" : route.tab}
					isPreview={route.page === "preview"}
				/>
			) : (
				<span className="project-scope-wide">Project-wide</span>
			)}
		</div>
	);
}

function EnvironmentScope({
	project,
	name,
	tab,
	isPreview,
}: {
	readonly project: string;
	readonly name: string;
	readonly tab: string;
	readonly isPreview: boolean;
}) {
	const [environments, reload] = useLoad(
		() => registry.listEnvironments({ project }),
		[project],
	);
	// A page that gives an environment its first resource says so, since that is what makes it exist.
	useEffect(() => {
		window.addEventListener("telos:environments-changed", reload);
		return () =>
			window.removeEventListener("telos:environments-changed", reload);
	}, [reload]);
	return (
		<ScopeSelect
			label={isPreview ? "Base environment" : "Environment"}
			value={name}
			options={environments.state === "ready" ? environments.value.environments : []}
			link={(next) => href.environment(project, next, tab)}
		/>
	);
}

function ScopeSelect({
	label,
	value,
	options,
	link,
}: {
	readonly label: string;
	readonly value: string;
	readonly options: readonly { readonly name: string }[];
	readonly link: (name: string) => string;
}) {
	return (
		<label className="project-scope-field">
			<span>{label}</span>
			<select
				title={value}
				value={value}
				disabled={!options.some(({ name }) => name !== value)}
				onChange={(event) => {
					navigateHash(link(event.currentTarget.value));
				}}
			>
				{!options.some(({ name }) => name === value) && (
					<option value={value}>{value}</option>
				)}
				{options.map(({ name }) => (
					<option key={name} value={name}>{name}</option>
				))}
			</select>
		</label>
	);
}
