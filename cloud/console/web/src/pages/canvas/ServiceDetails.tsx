import { type ReactNode, useEffect, useRef, useState } from "react";
import { placeableOn } from "telos/platform/providers";
import { href } from "../../router.ts";
import { messageOf } from "../../session.ts";
import { Button, Field, useInlineAction } from "../../ui.tsx";
import { implementation } from "../../words.ts";
import { type Connections, usable } from "../connections.ts";
import { useDrawerEdits } from "./Drawer.tsx";
import type { Inventory, Part } from "./graph.ts";
import type { RunsOnValues } from "./runsOn.ts";

/**
 * What a runtime or web app runs on, now and at the next deploy, and what the
 * catalog records about it: the one place where what a service runs on is
 * changed. Shown in a service's drawer on the canvas.
 */

function connectionLabel(
	target: NonNullable<Part["target"]>,
	connections: Connections,
) {
	if (target.customCredentials) return "Custom credentials";
	if (target.connection) {
		const found = connections.find((c) => c.id === target.connection);
		return found?.label ?? found?.name ?? target.connection;
	}
	return target.provider === "aws"
		? "Workspace AWS"
		: target.provider === "local"
			? "This machine"
			: "Default connection";
}

/** What the "runs on" form holds: text as typed, sent when saved. */
type Draft = {
	readonly provider: string;
	readonly connection: string;
	readonly region: string;
	readonly memoryMb: string;
	readonly timeoutSeconds: string;
};
/** A draft as the values a save writes. */
const valuesOfDraft = (draft: Draft): RunsOnValues => ({
	provider: draft.provider as RunsOnValues["provider"],
	connection: draft.connection,
	region: draft.region,
	memoryMb: draft.memoryMb === "" ? null : Number(draft.memoryMb),
	timeoutSeconds: draft.timeoutSeconds === "" ? null : Number(draft.timeoutSeconds),
});

/** Saves what a service runs on, as the canvas does: into its history, with a toast. Rejects with the server's words. */
export type SaveRunsOn = (
	part: Part,
	from: RunsOnValues,
	to: RunsOnValues,
) => Promise<void>;

/** The form's starting values: the resource's own choice, or "inherit" when it follows the environment. */
const draftOf = (resource: Part): Draft => ({
	provider:
		resource.target?.source === "own" ? resource.target.provider : "inherit",
	connection: resource.target?.connection ?? "",
	region: resource.target?.region ?? "",
	memoryMb: String(resource.target?.memoryMb ?? ""),
	timeoutSeconds: String(resource.target?.timeoutSeconds ?? ""),
});
/** A runtime that will run on AWS, chosen here or inherited: the one case with memory and timeout settings. */
const awsRuntime = (resource: Part, provider: string) =>
	resource.kind === "runtime" &&
	(provider === "aws" ||
		(provider === "inherit" && resource.inherited.provider === "aws"));

/**
 * What a runtime or web app runs on at the next deploy, changed in place:
 * "Change" turns the summary into its form, in the drawer's own tab. While
 * the form holds changes, closing the drawer or leaving it asks first.
 */
export function RunsOn({
	project,
	environment,
	previewBase,
	resource,
	inventory,
	connections,
	connectionsReady,
	editing,
	onEditing,
	onSaved,
	onSave,
}: {
	readonly project: string;
	readonly environment: string;
	readonly previewBase: string | undefined;
	readonly resource: Part;
	readonly inventory: Inventory;
	readonly connections: Connections;
	readonly connectionsReady: boolean;
	/** Whether the form is open; opened from the card's menu, too. */
	readonly editing: boolean;
	readonly onEditing: (editing: boolean) => void;
	readonly onSaved: () => void;
	readonly onSave: SaveRunsOn;
}) {
	// Closing the form (Cancel, or a save) gives focus back to Change, which opened it, rather than
	// leaving it on nothing.
	const [back, setBack] = useState(false);
	if (editing)
		return (
			<RunsOnEdit
				resource={resource}
				onSave={onSave}
				connections={connections}
				connectionsReady={connectionsReady}
				onDone={(saved) => {
					setBack(true);
					onEditing(false);
					if (saved) onSaved();
				}}
			/>
		);
	return (
		<RunsOnSummary
			project={project}
			previewBase={previewBase}
			resource={resource}
			inventory={inventory}
			connections={connections}
			focusChange={back}
			onEdit={() => {
				setBack(false);
				onEditing(true);
			}}
		/>
	);
}

/** The form, holding its draft; it reports unsaved changes to the drawer around it. */
function RunsOnEdit({
	resource,
	onSave,
	connections,
	connectionsReady,
	onDone,
}: {
	readonly resource: Part;
	readonly onSave: SaveRunsOn;
	readonly connections: Connections;
	readonly connectionsReady: boolean;
	readonly onDone: (saved: boolean) => void;
}) {
	const initial = draftOf(resource);
	const [draft, setDraft] = useState(initial);
	// Opened with Change: focus goes to its first field, where the change is made.
	const form = useRef<HTMLElement>(null);
	useEffect(() => {
		form.current?.querySelector<HTMLElement>("select, input")?.focus();
	}, []);
	const { busy, run, errorView } = useInlineAction(messageOf);
	const dirty =
		draft.provider !== initial.provider ||
		draft.connection !== initial.connection ||
		draft.region !== initial.region ||
		draft.memoryMb !== initial.memoryMb ||
		draft.timeoutSeconds !== initial.timeoutSeconds;
	// Saved as a step of the canvas's history; "Save and deploy" saves through here too.
	const write = async () => {
		await onSave(resource, valuesOfDraft(initial), valuesOfDraft(draft));
		onDone(true);
	};
	const save = () => run(write);
	useDrawerEdits(dirty, () =>
		write().then(
			() => true,
			() => false,
		),
	);
	return (
		<section ref={form} className="resource-panel-section">
			<h4>What {resource.name} runs on</h4>
			<RunsOnForm
				resource={resource}
				draft={draft}
				onChange={setDraft}
				connections={connections}
				connectionsReady={connectionsReady}
				busy={busy}
				dirty={dirty}
				moves={
					draft.provider !== initial.provider ||
					draft.connection !== initial.connection ||
					draft.region !== initial.region
				}
				errorView={errorView}
				onCancel={() => onDone(false)}
				onSave={() => void save()}
			/>
		</section>
	);
}

/**
 * Whose choice it runs on: its own, or the environment's default, saying
 * the size it sets for itself on top ("with 1024 MB"), which is its own.
 */
function chosenWords(resource: Part): string {
	const target = resource.target;
	if (!target) return "";
	if (target.source === "own") return "For this one";
	const sized = [
		...(target.memoryMb != null ? [`${target.memoryMb} MB`] : []),
		...(target.timeoutSeconds != null
			? [`a ${target.timeoutSeconds} s timeout`]
			: []),
	];
	return sized.length
		? `The environment's default, with ${sized.join(" and ")}`
		: "The environment's default";
}

/** What the resource runs on next, read-only, and why it cannot be edited when it cannot. */
function RunsOnSummary({
	project,
	previewBase,
	resource,
	inventory,
	connections,
	focusChange,
	onEdit,
}: {
	readonly project: string;
	readonly previewBase: string | undefined;
	readonly resource: Part;
	readonly inventory: Inventory;
	readonly connections: Connections;
	/** Just back from the form: Change, which opened it, takes focus again. */
	readonly focusChange: boolean;
	readonly onEdit: () => void;
}) {
	const section = useRef<HTMLElement>(null);
	useEffect(() => {
		if (focusChange)
			section.current?.querySelector<HTMLButtonElement>("button[data-runs-on-change]")?.focus();
	}, [focusChange]);
	const initialProvider = draftOf(resource).provider;
	const supported =
		!resource.target?.customCredentials &&
		(initialProvider === "inherit" ||
			initialProvider === "aws" ||
			initialProvider === "neon");
	return (
		<section ref={section} className="resource-panel-section">
			<h4>Runs on at the next deploy</h4>
			{resource.target ? (
				<dl className="resource-config">
					<dt>Chosen</dt>
					<dd>
						{chosenWords(resource)}
					</dd>
					<dt>Runs on</dt>
					<dd>{implementation(resource.target.provider, resource.kind)}</dd>
					{resource.target.provider && (
						<>
							<dt>Connection</dt>
							<dd>{connectionLabel(resource.target, connections)}</dd>
							<dt>Region</dt>
							<dd>{resource.target.region || "Its default region"}</dd>
						</>
					)}
					{resource.kind === "runtime" && resource.target.provider === "aws" && (
						<>
							<dt>Memory</dt>
							<dd>{resource.target.memoryMb ?? 512} MB</dd>
							<dt>Timeout</dt>
							<dd>{resource.target.timeoutSeconds ?? 30} seconds</dd>
						</>
					)}
				</dl>
			) : (
				<p className="small muted">Set in project code.</p>
			)}
			{resource.editable && supported && (
				<Button data-runs-on-change onClick={onEdit}>
					Change
				</Button>
			)}
			{!resource.editable && (
				<p className="small muted">
					{inventory.preview ? (
						<>
							Inherited from{" "}
							<a
								href={href.environment(
									project,
									previewBase ?? inventory.configEnvironment,
								)}
							>
								{inventory.configEnvironment}
							</a>
							. Change the environment to configure future previews.
						</>
					) : !resource.known ? (
						"This resource is no longer in the latest recorded catalog."
					) : (
						"Configure this environment in the console before editing services."
					)}
				</p>
			)}
			{resource.editable && !supported && (
				<p className="small muted">
					These legacy settings are read-only. Migrate to a supported
					workspace connection before editing.
				</p>
			)}
		</section>
	);
}

/** The form that changes what a runtime or web app runs on. Its values live in the panel. */
function RunsOnForm({
	resource,
	draft,
	onChange,
	connections,
	connectionsReady,
	busy,
	dirty,
	moves,
	errorView,
	onCancel,
	onSave,
}: {
	readonly resource: Part;
	readonly draft: Draft;
	readonly onChange: (draft: Draft) => void;
	readonly connections: Connections;
	readonly connectionsReady: boolean;
	readonly busy: boolean;
	readonly dirty: boolean;
	/** The draft changes where it runs (provider, connection, or region), not only its size. */
	readonly moves: boolean;
	readonly errorView: ReactNode;
	readonly onCancel: () => void;
	readonly onSave: () => void;
}) {
	const { provider, connection, region, memoryMb, timeoutSeconds } = draft;
	const chooseProvider = (next: string) => {
		const defaults =
			next === resource.target?.provider
				? resource.target
				: next === "inherit"
					? resource.inherited
					: null;
		onChange({
			...draft,
			provider: next,
			connection: defaults?.connection ?? "",
			region:
				defaults?.region ||
				(next === "neon" ? "aws-us-east-1" : next === "aws" ? "us-east-2" : ""),
		});
	};
	const available = connections.filter(
		(c) =>
			c.provider === provider &&
			usable(c),
	);
	return (
		<form
			className="form resource-mapping-form"
			onSubmit={(e) => {
				e.preventDefault();
				onSave();
			}}
		>
			<Field label="Runs on">
				<select
					className="input"
					value={provider}
					onChange={(e) => chooseProvider(e.target.value)}
					disabled={busy}
				>
					<option value="inherit">
						Same as the environment:{" "}
						{implementation(resource.inherited.provider, resource.kind)}
					</option>
					{placeableOn(resource.kind).map((place) => (
						<option key={place} value={place}>
							{implementation(place, resource.kind)}
						</option>
					))}
				</select>
			</Field>
			{provider !== "inherit" && (
				<>
					<Field label="Connection">
						<select
							className="input"
							value={connection}
							onChange={(e) =>
								onChange({ ...draft, connection: e.target.value })
							}
							disabled={busy || !connectionsReady}
						>
							<option value="">
								{provider === "aws" ? "Workspace AWS" : "Default connection"}
							</option>
							{connection && !available.some((c) => c.id === connection) && (
								<option value={connection}>{connection} (not connected)</option>
							)}
							{available.map((c) => (
								<option key={c.id} value={c.id}>
									{c.label ?? c.name ?? c.id}
								</option>
							))}
						</select>
					</Field>
					<Field label="Region">
						<input
							className="input"
							value={region}
							required
							pattern="[a-z][a-z0-9\-]+"
							onChange={(e) => onChange({ ...draft, region: e.target.value })}
							disabled={busy}
							placeholder={provider === "neon" ? "aws-us-east-1" : "us-east-2"}
						/>
					</Field>
				</>
			)}
			{awsRuntime(resource, provider) && (
				<div className="row">
					<Field
						label="Memory (MB)"
						help="128–10240 MB. Leave blank for 512 MB."
					>
						<input
							className="input"
							type="number"
							min={128}
							max={10240}
							step={1}
							value={memoryMb}
							placeholder="512"
							disabled={busy}
							onChange={(e) => onChange({ ...draft, memoryMb: e.target.value })}
						/>
					</Field>
					<Field
						label="Timeout (seconds)"
						help="1–900 seconds. Leave blank for 30 seconds."
					>
						<input
							className="input"
							type="number"
							min={1}
							max={900}
							step={1}
							value={timeoutSeconds}
							placeholder="30"
							disabled={busy}
							onChange={(e) =>
								onChange({ ...draft, timeoutSeconds: e.target.value })
							}
						/>
					</Field>
				</div>
			)}
			<p className="small muted">Changes apply on the next deploy.</p>
			{moves && (
				<p className="small muted">
					A different connection or region can replace infrastructure and change
					its endpoint.
				</p>
			)}
			{errorView}
			<div className="integration-footer">
				<Button disabled={busy} onClick={onCancel}>
					Cancel
				</Button>
				<Button
					tone="primary"
					type="submit"
					disabled={
						busy || !dirty || (!connectionsReady && provider !== "inherit")
					}
				>
					{busy ? "Saving…" : "Save settings"}
				</Button>
			</div>
		</form>
	);
}

