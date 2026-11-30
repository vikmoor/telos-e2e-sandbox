import { useState } from "react";
import { registry } from "~telos/browser";
import { isUnauthorized, messageOf, signOut } from "../../session.ts";
import { implementation } from "../../words.ts";
import { anyRegionName } from "../accountRegions.ts";
import { Button, Show, useLoad, useToast } from "../../ui.tsx";
import { beingDeleted, isExternal } from "./status.ts";
import { Dialog } from "../../Dialog.tsx";

/** An environment with nothing yet: add a database, or take the same set another environment has. */
export function NoResources({
	project,
	environment,
	sources,
	onAdd,
	onCopied,
}: {
	readonly project: string;
	readonly environment: string;
	readonly sources: readonly string[];
	readonly onAdd: () => void;
	readonly onCopied: (queued: boolean) => void;
}) {
	return (
		<div className="empty">
			<h3>No resources yet</h3>
			<p>
				A resource is something {environment} keeps between deploys, such as a
				database. It is created once and stays until you delete it.
			</p>
			<p style={{ marginTop: "1rem" }}>
				<Button tone="primary" onClick={onAdd}>
					Add database
				</Button>
			</p>
			{sources.length > 0 && (
				<CopyForm
					project={project}
					environment={environment}
					sources={sources}
					label="Or copy resources from"
					onCopied={onCopied}
				/>
			)}
		</div>
	);
}

/** Copying another environment's databases, each created empty here, as a dialog the Add menu opens. */
export function CopyDatabases({
	project,
	environment,
	sources,
	onClose,
	onCopied,
}: {
	readonly project: string;
	readonly environment: string;
	readonly sources: readonly string[];
	readonly onClose: () => void;
	readonly onCopied: (queued: boolean) => void;
}) {
	return (
		<Dialog
			title="Copy databases"
			subtitle={`From another environment of ${project} into ${environment}.`}
			busy={false}
			dirty={false}
			onClose={onClose}
		>
			{() => (
				<div className="integration-modal-body">
					<CopyForm
						project={project}
						environment={environment}
						sources={sources}
						label="Copy from"
						onCopied={onCopied}
					/>
				</div>
			)}
		</Dialog>
	);
}

function CopyForm({
	project,
	environment,
	sources,
	label,
	onCopied,
}: {
	readonly project: string;
	readonly environment: string;
	readonly sources: readonly string[];
	readonly label: string;
	readonly onCopied: (queued: boolean) => void;
}) {
	const [from, setFrom] = useState(sources[0] ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const toast = useToast();
	const chosen = sources.includes(from) ? from : (sources[0] ?? "");
	const copy = async () => {
		setBusy(true);
		setError(null);
		try {
			const { jobs } = await registry.copyInstances({
				project,
				environment,
				from: chosen,
			});
			toast(
				jobs.length
					? `Creating ${jobs.length} database${jobs.length === 1 ? "" : "s"} in ${environment}`
					: `${chosen} has nothing to copy`,
			);
			onCopied(jobs.length > 0);
		} catch (failure) {
			if (isUnauthorized(failure)) void signOut();
			setError(messageOf(failure));
		} finally {
			setBusy(false);
		}
	};
	return (
		<form
			className="copy-resources"
			onSubmit={(event) => {
				event.preventDefault();
				void copy();
			}}
		>
			<span className="inline">
				<label htmlFor={`copy-resources-from-${environment}`}>{label}</label>
				<select
					id={`copy-resources-from-${environment}`}
					className="input"
					style={{ width: "auto" }}
					value={chosen}
					disabled={busy}
					data-autofocus
					onChange={(e) => setFrom(e.target.value)}
				>
					{sources.map((name) => (
						<option key={name} value={name}>
							{name}
						</option>
					))}
				</select>
				<Button type="submit" tone="primary" disabled={busy || !chosen}>
					{busy ? "Copying…" : "Copy databases"}
				</Button>
			</span>
			<CopyList project={project} from={chosen} />
			<p className="small" style={{ marginTop: "0.6rem" }}>
				Each one is created empty here, through the same connection and in the same region as in{" "}
				{chosen}. No data is copied.
			</p>
			{error && (
				<p className="notice error" role="alert">
					{error}
				</p>
			)}
		</form>
	);
}

/** What copying from `from` creates here: each database Telos made there; one recorded by hand is not copied. */
function CopyList({ project, from }: { readonly project: string; readonly from: string }) {
	const [instances] = useLoad(
		() => (from ? registry.environmentInstances({ project, environment: from }) : Promise.resolve(null)),
		[project, from],
	);
	return (
		<div className="copy-list">
			<Show of={instances} skeleton={2}>
				{(value) => {
					const resources = value?.resources ?? [];
					// Only a database on record is copied: one still waiting to be created there has none yet.
					const waiting = resources.filter((r) => r.status === "pending");
					// One being deleted there is not copied: it is going.
					const going = resources.filter((r) => !isExternal(r) && beingDeleted(r));
					const made = resources.filter(
						(r) => !isExternal(r) && r.status !== "pending" && !beingDeleted(r),
					);
					const external = resources.filter((r) => isExternal(r) && r.status !== "pending");
					return (
						<>
							<p className="small">
								{made.length
									? `Creates ${made.length} database${made.length === 1 ? "" : "s"}:`
									: `${from} has no database Telos made, so nothing is copied.`}
							</p>
							{made.length > 0 && (
								<ul className="copy-list-items">
									{made.map((r) => (
										<li key={r.name}>
											<strong>{r.name}</strong>{" "}
											<span className="muted small">
												{[implementation(r.provider, "database"), r.region && anyRegionName(r.region)]
													.filter(Boolean)
													.join(" · ")}
											</span>
										</li>
									))}
								</ul>
							)}
							{waiting.length > 0 && (
								<p className="small muted">
									Not copied yet: {waiting.map((r) => r.name).join(", ")}, still waiting
									to be created in {from}. Copy again, or add{" "}
									{waiting.length === 1 ? "it" : "them"} here, once{" "}
									{waiting.length === 1 ? "it is" : "they are"}.
								</p>
							)}
							{going.length > 0 && (
								<p className="small muted">
									Not copied: {going.map((r) => r.name).join(", ")}, being deleted in {from}.
								</p>
							)}
							{external.length > 0 && (
								<p className="small muted">
									Not copied: {external.map((r) => r.name).join(", ")}, recorded by
									URL in {from}. Add {external.length === 1 ? "it" : "each"} here with
									its own URL.
								</p>
							)}
						</>
					);
				}}
			</Show>
		</div>
	);
}
