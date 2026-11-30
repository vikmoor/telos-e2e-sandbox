import { registry } from "~telos/browser";
import { Pill, Show, useLoad } from "../ui.tsx";

type Environments = Awaited<
	ReturnType<typeof registry.listEnvironments>
>["environments"];
export type Current = NonNullable<Environments[number]["current"]>;
type Catalog = Awaited<ReturnType<typeof registry.getCatalog>>["catalog"];

/** The modules, endpoints, and web apps of one recorded catalog: what a deploy put up. */
export function DeploymentCatalog({
	project,
	fingerprint,
}: {
	readonly project: string;
	readonly fingerprint: string;
}) {
	const [catalog] = useLoad(
		() => registry.getCatalog({ project, fingerprint }),
		[project, fingerprint],
	);
	return (
		<Show of={catalog}>
			{({ catalog }) => <ModulesView catalog={catalog} />}
		</Show>
	);
}

function ModulesView({ catalog }: { readonly catalog: Catalog }) {
	return (
		<div className="list-tight" style={{ padding: "0.5rem 1.1rem 1rem" }}>
			{catalog.modules.map((module) => (
				<div key={module.name}>
					<strong>{module.name}</strong>
					<span className="muted small">
						{" "}
						{[
							["databases", module.databases],
							["repositories", module.repositories],
							["readers", module.readers],
							["ports", module.ports],
							["secrets", module.secrets],
						]
							.filter(
								(entry): entry is [string, readonly string[]] =>
									Array.isArray(entry[1]) && entry[1].length > 0,
							)
							.map(([label, names]) => `${label}: ${names.join(", ")}`)
							.join(" · ")}
					</span>
					<table className="compact">
						<tbody>
							{module.endpoints.map((endpoint) => (
								<tr key={endpoint.address}>
									<td className="mono">
										{endpoint.http ? (
											`${endpoint.http.method} ${endpoint.http.path}`
										) : (
											<span className="muted">internal</span>
										)}
									</td>
									<td className="mono muted">{endpoint.address}</td>
									<td>
										<Pill>{endpoint.mode}</Pill>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			))}
			{catalog.webApps.length > 0 && (
				<span className="muted small">
					Web apps:{" "}
					{catalog.webApps
						.map((w) => `${w.name} (API under ${w.api})`)
						.join(", ")}
				</span>
			)}
		</div>
	);
}
