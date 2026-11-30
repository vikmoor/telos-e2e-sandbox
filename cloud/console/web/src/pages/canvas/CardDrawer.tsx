import type { registry } from "~telos/browser";
import { href } from "../../router.ts";
import { Button, type Loaded, Pill, when } from "../../ui.tsx";
import { KIND_WORD } from "../../words.ts";
import type { Connections } from "../connections.ts";
import { ProviderIcon } from "../ProviderIcon.tsx";
import { InPreviews } from "../resources/InPreviews.tsx";
import { BINDING_STATE } from "../resources/status.ts";
import type { Answers } from "./bindings.ts";
import {
	type DatabaseActions,
	DatabaseOverview,
	DatabaseSettings,
} from "./DatabaseDetails.tsx";
import { Drawer, type DrawerTab } from "./Drawer.tsx";
import {
	type Card,
	type CardView,
	type Instances,
	type Inventory,
} from "./graph.ts";
import {
	answerWith,
	bindingsLocked,
	DatabaseAnswers,
	MenuButton,
	NameRow,
} from "./BindingsPanels.tsx";
import { DatabaseIcon } from "./icons.tsx";
import { CatalogUses, ResourceDetails } from "./CatalogDetails.tsx";
import { DatabaseSchemaPanel } from "./DatabaseSchemaPanel.tsx";
import type { SettingsRevision } from "./revision.ts";
import { RunsOn, type SaveRunsOn } from "./ServiceDetails.tsx";

type Config = Loaded<Awaited<ReturnType<typeof registry.getConfig>>>;

/** Everything a card's drawer reads and can ask for, from the canvas that holds it. */
export type DrawerContext = DatabaseActions & {
	readonly project: string;
	readonly environment: string;
	readonly previewBase: string | undefined;
	readonly inventory: Inventory | null;
	/** The environment as it will be once the binding change on its way is saved. */
	readonly view: Instances;
	readonly answers: Answers;
	readonly config: Config;
	/** Whether `config` is the settings as they stand: read since the canvas's last save. */
	readonly configCurrent: boolean;
	/** The canvas's one settings revision, which every save names and moves on. */
	readonly revisions: SettingsRevision;
	readonly reloadConfig: () => void;
	readonly connections: Connections;
	readonly connectionsReady: boolean;
	/** The catalogs cards are read from: the latest requirements', and the live deploy's. */
	readonly catalog: {
		readonly latest: string | undefined;
		readonly deployed: string | undefined;
	};
	/** Optional baseline catalog fingerprint for highlighting schema additions in a PR. */
	readonly compareTo?: string | undefined;
	/** Optional applied migrations per database name (from receipt). */
	readonly appliedMigrationsByDb?: ReadonlyMap<string, readonly string[]> | undefined;
	/** Optional PR-inline callback for configuring an unbound database on the base environment. */
	readonly onConfigureBinding?: ((declaredName: string) => void) | undefined;
	/** The declared database names a runtime uses. */
	readonly namesOf: (runtime: string) => readonly string[];
	/** A binding change is being saved: bindings cannot change until it lands. */
	readonly busy: boolean;
	/** The declared names whose change is being saved. */
	readonly saving: ReadonlySet<string>;
	readonly onAdd: (name: string) => void;
	/** Change bindings at once, as dragging a line does. */
	readonly onApply: (changes: Answers) => void;
	/** Whether the runs-on form is open. */
	readonly runsOnEditing: boolean;
	readonly onRunsOnEditing: (editing: boolean) => void;
	readonly onRunsOnSaved: () => void;
	readonly onSaveRunsOn: SaveRunsOn;
	readonly onOpenCard: (id: string, view?: string) => void;
};

/** The drawer for one card, with the tabs that suit what it is. */
export function CardDrawer({
	id,
	card,
	view,
	tab,
	dirty,
	onView,
	onClose,
	onUnknownView,
	context,
}: {
	readonly id: string;
	readonly card: Card;
	readonly view: CardView;
	readonly tab: string | undefined;
	readonly dirty: () => boolean;
	readonly onView: (view: string) => void;
	readonly onClose: () => void;
	readonly onUnknownView?: (() => void) | undefined;
	readonly context: DrawerContext;
}) {
	const tabs = tabsOf(card, view, context);
	const kind = card.kind === "service" ? KIND_WORD[card.part.kind] : KIND_WORD.database;
	return (
		<Drawer
			id={id}
			card={card.id}
			icon={
				card.kind === "name" ? (
					<span className="provider-icon provider-custom">
						<DatabaseIcon size={20} />
					</span>
				) : (
					<ProviderIcon kind={view.icon} />
				)
			}
			title={view.title}
			subtitle={
				<>
					{kind} · {context.environment}{" "}
					<Pill tone={view.status.tone}>{view.status.label}</Pill>
				</>
			}
			tabs={tabs}
			view={tab}
			dirty={dirty}
			onView={onView}
			onClose={onClose}
			onUnknownView={onUnknownView}
		/>
	);
}

function tabsOf(card: Card, view: CardView, context: DrawerContext): DrawerTab[] {
	switch (card.kind) {
		case "service":
			return serviceTabs(card.part, view, context);
		case "database":
			return databaseTabs(card.resource, view, context);
		case "name":
			return nameTabs(card, context);
	}
}

function serviceTabs(
	part: NonNullable<Inventory>["services"][number],
	view: CardView,
	context: DrawerContext,
): DrawerTab[] {
	const { inventory } = context;
	const names = part.kind === "runtime" ? context.namesOf(part.name) : [];
	const locked = bindingsLocked(context);
	const tabs: DrawerTab[] = [
		{
			key: "overview",
			label: "Overview",
			content: (
				<>
					<section className="resource-panel-section">
						<div className="canvas-line">
							<h4>Last deploy</h4>
							<Pill tone={view.status.tone}>{view.status.label}</Pill>
						</div>
						{part.deployed ? (
							<>
								<div className="resource-provider">
									<ProviderIcon kind={part.deployed.provider} />
									<div>
										<strong>{view.detail}</strong>
										{inventory?.deployedAt && (
											<time className="resource-caption" dateTime={inventory.deployedAt}>
												{when(inventory.deployedAt)}
											</time>
										)}
									</div>
								</div>
								{part.deployed.url && (
									<a
										className="resource-endpoint"
										href={part.deployed.url}
										target="_blank"
										rel="noreferrer"
									>
										{part.deployed.url} ↗
									</a>
								)}
							</>
						) : (
							<p className="small muted">
								Not deployed here yet. It runs once {context.environment} is
								deployed.
							</p>
						)}
						{!part.known && (
							<p className="small muted">
								It is no longer in the latest recorded catalog.
							</p>
						)}
					</section>
					{names.length > 0 && (
						<section className="resource-panel-section">
							<div className="canvas-line">
								<h4>Databases it uses</h4>
								<Button size="sm" tone="ghost" onClick={() => context.onOpenCard(`${part.kind}:${part.name}`, "databases")}>
									Change
								</Button>
							</div>
							<ul className="canvas-uses">
								{names.map((name) => {
									const resource = context.answers[name] ?? name;
									return (
										<li key={name}>
											<span>
												<strong>{name}</strong>
												{resource !== name && <span className="muted"> → {resource}</span>}
											</span>
										</li>
									);
								})}
							</ul>
						</section>
					)}
				</>
			),
		},
	];
	if (inventory)
		tabs.push({
			key: "runs-on",
			label: "Runs on",
			content: (
				<RunsOn
					project={context.project}
					environment={context.environment}
					previewBase={context.previewBase}
					resource={part}
					inventory={inventory}
					connections={context.connections}
					connectionsReady={context.connectionsReady}
					editing={context.runsOnEditing}
					onEditing={context.onRunsOnEditing}
					onSaved={context.onRunsOnSaved}
					onSave={context.onSaveRunsOn}
				/>
			),
		});
	if (names.length > 0)
		tabs.push({
			key: "databases",
			label: "Databases",
			content: (
				<section className="resource-panel-section">
					<p className="small muted editor-note">
						{part.name}'s modules declare these databases by name. Each is
						answered by the database of the same name unless you choose another;
						a choice applies at once and reaches {part.name} on the next deploy.
						You can also drag a line from {part.name} to a database on the canvas.
					</p>
					<ul className="canvas-rows">
						{names.map((name) => (
							<NameRow key={name} declared={name} context={context} />
						))}
					</ul>
					{locked && <p className="small muted">{locked}</p>}
				</section>
			),
		});
	// A service not deployed yet is read from the latest requirements, as is anything they add.
	const fingerprint = part.deployed
		? (context.catalog.deployed ?? context.catalog.latest)
		: (context.catalog.latest ?? context.catalog.deployed);
	tabs.push({
		key: "catalog",
		label: "Catalog",
		content: (
			<>
				<CatalogUses
					key={fingerprint}
					project={context.project}
					resource={part}
					fingerprint={fingerprint}
					deployed={fingerprint !== undefined && fingerprint === context.catalog.deployed}
				/>
				{inventory && <ResourceDetails inventory={inventory} />}
			</>
		),
	});
	return tabs;
}

function databaseTabs(
	resource: Instances["resources"][number],
	face: CardView,
	context: DrawerContext,
): DrawerTab[] {
	const { view, config } = context;
	const readOnly = view.base !== null;
	const spec =
		config.state === "ready"
			? config.value.config?.environments[context.environment]
			: undefined;
	const tabs: DrawerTab[] = [
		{
			key: "overview",
			label: "Overview",
			content: (
				<DatabaseOverview
					resource={resource}
					wait={face.wait}
					connections={context.connections}
					readOnly={context.readOnly}
					retrying={context.retrying}
					previewBase={context.previewBase}
					project={context.project}
					onRetry={context.onRetry}
					onEndJob={context.onEndJob}
					onChangeUrl={context.onChangeUrl}
					onDelete={context.onDelete}
					onBindings={context.onBindings}
					declares={context.declares}
				/>
			),
		},
		{
			key: "schema",
			label: "Schema",
			content: (
				<>
					{(resource.boundAs.length > 0 ? resource.boundAs : [resource.name]).map(
						(dbName) => (
							<DatabaseSchemaPanel
								key={dbName}
								project={context.project}
								databaseName={dbName}
								fingerprint={context.catalog.latest ?? context.catalog.deployed}
								compareTo={context.compareTo}
								appliedMigrations={context.appliedMigrationsByDb?.get(dbName)}
							/>
						),
					)}
				</>
			),
		},
	];
	// A project without an application declares no names: there is nothing to bind.
	if (context.declares)
		tabs.push({
			key: "bindings",
			label: "Bindings",
			content: (
				<>
					<DatabaseAnswers resource={resource} context={context} />
					{resource.boundAs.map((name) => (
						<CatalogUses
							key={`${name}:${context.catalog.latest}`}
							title={`${name} in the catalog`}
							project={context.project}
							resource={{ kind: "database", name }}
							fingerprint={context.catalog.latest ?? context.catalog.deployed}
							deployed={!context.catalog.latest}
						/>
					))}
				</>
			),
		});
	if (!readOnly)
		tabs.push({
			key: "previews",
			label: "Previews",
			content:
				spec?.previews && config.state === "ready" ? (
					<section className="resource-panel-section">
						<InPreviews
							project={context.project}
							environment={context.environment}
							spec={spec}
							revision={context.configCurrent ? config.value.revision : ""}
							revisions={context.revisions}
							resources={view.resources}
							only={resource.name}
							reloadConfig={context.reloadConfig}
						/>
					</section>
				) : (
					<p className="small muted">
						{config.state === "loading"
							? "Loading settings…"
							: config.state === "error"
								? `Settings could not be read: ${config.message}`
								: (
									<>
										Previews are off for {context.environment}. Turn them on under{" "}
										<a href={href.environment(context.project, context.environment, "settings")}>
											Environment settings
										</a>
										.
									</>
								)}
					</p>
				),
		});
	tabs.push({
		key: "settings",
		label: "Settings",
		content: (
			<DatabaseSettings
				resource={resource}
				readOnly={context.readOnly}
				project={context.project}
				previewBase={context.previewBase}
				onChangeUrl={context.onChangeUrl}
				onDelete={context.onDelete}
				onBindings={context.onBindings}
				onEndJob={context.onEndJob}
				wait={face.wait}
			/>
		),
	});
	return tabs;
}

function nameTabs(
	card: Extract<Card, { readonly kind: "name" }>,
	context: DrawerContext,
): DrawerTab[] {
	const [first] = card.bindings;
	const declared = card.bindings.map((b) => b.declared);
	const missing = first?.state === "missing";
	const words = declared.join(", ");
	return [
		{
			key: "overview",
			label: "Overview",
			content: (
				<>
					<section className="resource-panel-section">
						<h4>
							{missing ? `No database answers ${words}` : `${words} in this preview`}
						</h4>
						<p className="small">
							{missing
								? `The application declares ${words}, and ${context.environment} has no database named ${card.resource}. A deploy is blocked until every name has a database that is ready.`
								: first?.state === "shared" && first.sharedFrom
									? `This preview uses ${first.sharedFrom}'s own ${card.resource}: it reads and writes that environment's data.`
									: first?.state === "to-create" && context.previewBase
										? `This preview gets its own copy of ${context.previewBase}'s ${card.resource} on its next deploy.`
										: first
											? `${BINDING_STATE[first.state].label}.`
											: null}
						</p>
						{first?.problem &&
							(first.state === "removal-failed" ||
								first.state === "foreign" ||
								first.state === "conflict") && <p className="small">{first.problem}</p>}
						{missing && !context.readOnly && (
							<div className="inline">
								<Button tone="primary" onClick={() => context.onAdd(card.resource)}>
									Add database {card.resource}
								</Button>
							</div>
						)}
						{context.readOnly && context.previewBase && (
							<div className="domain-row" style={{ marginTop: "0.45rem" }}>
								{missing && context.onConfigureBinding ? (
									<Button
										tone="primary"
										onClick={() => context.onConfigureBinding?.(card.resource)}
									>
										Configure binding for {card.resource}
									</Button>
								) : (
									<p className="small muted">
										Databases are changed on{" "}
										<a href={href.environment(context.project, context.previewBase)}>
											{context.previewBase}
										</a>
										.
									</p>
								)}
							</div>
						)}
					</section>
					{missing && !context.readOnly && context.view.resources.length > 0 && (
						<section className="resource-panel-section">
							<div className="canvas-line">
								<h4>Or answer it with a database {context.environment} has</h4>
								{declared.map((name) => (
									<MenuButton
										key={name}
										label={declared.length > 1 ? `Answer ${name} with…` : "Answer with…"}
										menuLabel={`Databases that could answer ${name}`}
										disabled={context.busy || bindingsLocked(context) !== null}
										items={() => answerWith(name, context)}
									/>
								))}
							</div>
							<p className="small muted">
								The line moves at once; the application uses that database for {words}{" "}
								from the next deploy.
							</p>
						</section>
					)}
				</>
			),
		},
		{
			key: "schema",
			label: "Schema",
			content: (
				<DatabaseSchemaPanel
					project={context.project}
					databaseName={declared[0] ?? card.resource}
					fingerprint={context.catalog.latest ?? context.catalog.deployed}
					compareTo={context.compareTo}
					appliedMigrations={context.appliedMigrationsByDb?.get(
						declared[0] ?? card.resource,
					)}
				/>
			),
		},
		{
			key: "catalog",
			label: "Catalog",
			content: (
				<>
					{declared.map((name) => (
						<CatalogUses
							key={`${name}:${context.catalog.latest}`}
							title={`${name} in the catalog`}
							project={context.project}
							resource={{ kind: "database", name }}
							fingerprint={context.catalog.latest ?? context.catalog.deployed}
							deployed={!context.catalog.latest}
						/>
					))}
				</>
			),
		},
	];
}
