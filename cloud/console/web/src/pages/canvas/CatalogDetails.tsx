import { registry } from "~telos/browser";
import { Button, Show, useLoad, when } from "../../ui.tsx";
import type { Inventory, Part } from "./graph.ts";

/**
 * A recorded catalog, with the runtime layout the console stores with it
 * but does not otherwise read. Catalogs written before layout was recorded
 * have none.
 */
type Catalog = Awaited<ReturnType<typeof registry.getCatalog>>["catalog"] & {
	readonly layout?: {
		readonly runtimes: readonly {
			readonly name: string;
			readonly modules: readonly string[];
		}[];
	};
};

/** What a catalog records around one part: the modules a runtime hosts and what they declare, the modules that declare a database, or a web app's API path. */
function catalogUses(
	catalog: Catalog,
	resource: Pick<Part, "kind" | "name">,
): readonly (readonly [string, readonly string[]])[] {
	const runtimes = catalog.layout?.runtimes ?? [];
	switch (resource.kind) {
		case "runtime": {
			const runtime = runtimes.find(({ name }) => name === resource.name);
			const modules = catalog.modules.filter(({ name }) =>
				runtime?.modules.includes(name),
			);
			return [
				["Modules", modules.map(({ name }) => name)],
				[
					"Databases those modules declare",
					[...new Set(modules.flatMap(({ databases }) => databases))],
				],
				[
					"Secrets those modules declare",
					[...new Set(modules.flatMap(({ secrets }) => secrets))],
				],
			];
		}
		case "database": {
			const moduleNames = catalog.modules
				.filter(({ databases }) => databases.includes(resource.name))
				.map(({ name }) => name);
			return [
				["Modules that declare it", moduleNames],
				[
					"Runtimes hosting those modules",
					runtimes
						.filter(({ modules }) =>
							modules.some((name) => moduleNames.includes(name)),
						)
						.map(({ name }) => name),
				],
			];
		}
		case "webApp": {
			const webApp = catalog.webApps.find(({ name }) => name === resource.name);
			return webApp ? [["API path", [webApp.api]]] : [];
		}
	}
}

export function CatalogUses({
	project,
	resource,
	fingerprint,
	deployed,
	title = "In the catalog",
}: {
	readonly project: string;
	/** A service, or a database name the application declares. */
	readonly resource: Pick<Part, "kind" | "name">;
	readonly fingerprint: string | undefined;
	readonly deployed: boolean;
	readonly title?: string;
}) {
	const [loaded, reload] = useLoad(
		() =>
			fingerprint
				? registry.getCatalog({ project, fingerprint })
				: Promise.resolve(null),
		[project, fingerprint],
	);
	return (
		<section className="resource-panel-section">
			<h4>{title}</h4>
			<Show
				of={loaded}
				skeleton={1}
				retry={
					<Button size="sm" onClick={reload}>
						Retry catalog
					</Button>
				}
			>
				{(result) => {
					if (!result)
						return (
							<p className="small muted">No recorded catalog is available.</p>
						);
					const uses = catalogUses(result.catalog, resource).filter(
						([, values]) => values.length > 0,
					);
					return (
						<>
							<p className="small muted">
								{deployed
									? "From the live deploy"
									: "From the latest recorded requirements"}
							</p>
							{uses.length ? (
								<dl className="resource-config resource-uses">
									{uses.map(([label, values]) => (
										<div key={label}>
											<dt>{label}</dt>
											<dd>{values.join(", ")}</dd>
										</div>
									))}
								</dl>
							) : (
								<p className="small muted">
									This catalog records nothing more about it.
								</p>
							)}
						</>
					);
				}}
			</Show>
		</section>
	);
}

/** The deployment and requirements the application view was read from. */
export function ResourceDetails({ inventory }: { readonly inventory: Inventory }) {
	return (
		<details className="integration-details">
			<summary>Requirements and deployment details</summary>
			<dl>
				<dt>Last deployed</dt>
				<dd>
					{inventory.deployedAt ? when(inventory.deployedAt) : "Not deployed"}
				</dd>
				{inventory.catalog && (
					<>
						<dt>Requirements</dt>
						<dd>
							{when(inventory.catalog.recordedAt)} ·{" "}
							{inventory.catalog.fingerprint}
						</dd>
					</>
				)}
			</dl>
			{Object.keys(inventory.details).length > 0 && (
				<>
					<p className="small muted">
						Deployment identifiers (shared across the application)
					</p>
					<dl>
						{Object.entries(inventory.details).map(([key, value]) => (
							<div key={key}>
								<dt>{key}</dt>
								<dd>
									<code>{value}</code>
								</dd>
							</div>
						))}
					</dl>
				</>
			)}
		</details>
	);
}
