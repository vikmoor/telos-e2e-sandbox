import { registry } from "~telos/browser";
import { Button, useToast } from "../../ui.tsx";
import { KIND_WORD } from "../../words.ts";
import { ConfirmByName } from "../ConfirmByName.tsx";
import { Dialog } from "../../Dialog.tsx";
import { listWords } from "../canvas/bindings.ts";
import { beingCreated, isExternal, phaseOf, type Resource } from "./status.ts";

export function DeleteResource({
	project,
	environment,
	resource,
	onClose,
	onDeleted,
	onBindings,
	before,
}: {
	readonly project: string;
	readonly environment: string;
	readonly resource: Resource;
	readonly onClose: () => void;
	readonly onDeleted: (queued: boolean) => void;
	/** The way to unbind it: where its bindings are changed. */
	readonly onBindings?: () => void;
	/**
	 * Asked before deleting: false when the database has gone meanwhile (deleted elsewhere), which
	 * whoever asked handles quietly; nothing is sent.
	 */
	readonly before?: (() => Promise<boolean>) | undefined;
}) {
	const external = isExternal(resource);
	const verb = external ? "Remove" : "Delete";
	const toast = useToast();
	// Still being created: the delete waits for that to finish.
	const creating = beingCreated(resource);
	// Its create failed: it never held anything, and deleting clears what is on record of it.
	const neverMade = !creating && !external && phaseOf(resource).failed === "create";
	const subtitle = `${KIND_WORD[resource.kind]} · ${project} / ${environment}`;
	// Names bound to it on purpose (not its own): the next deploy uses it for them.
	const bound = resource.boundAs.filter((declared) => declared !== resource.name);
	// Its own name, answered by it by default and not deployed yet: deleting leaves that name unanswered.
	const own = !resource.inUse && resource.boundAs.includes(resource.name);
	// Known up front to be refused: say why and lead to the way out, with nothing to confirm.
	if (resource.inUse || bound.length > 0)
		return (
			<Dialog
				title={`${resource.name} is in use`}
				subtitle={subtitle}
				busy={false}
				dirty={false}
				onClose={onClose}
			>
				{(requestClose) => (
					<div className="integration-modal-body form">
						{resource.inUse ? (
							<>
								<p>
									The deployed application uses {resource.name}
									{resource.boundAs.length > 0 ? ` as ${listWords(resource.boundAs)}` : ""}, so it
									cannot be {external ? "removed" : "deleted"} yet.
								</p>
								<p className="small muted">
									Bind {resource.boundAs.length > 1 ? "those names" : resource.boundAs.length ? "that name" : "its names"} to
									another database and deploy. Once the deployed application no longer uses it,
									you can {verb.toLowerCase()} it here.
								</p>
							</>
						) : (
							<>
								<p>
									{resource.name} answers {listWords(bound)} from the next deploy, so it cannot be{" "}
									{external ? "removed" : "deleted"} yet: {bound.length > 1 ? "those names" : "that name"} would
									be answered by nothing.
								</p>
								<p className="small muted">
									Bind {listWords(bound)} to another database, or back to{" "}
									{bound.length > 1 ? "their" : "its"} own, first. Then you can {verb.toLowerCase()}{" "}
									{resource.name} here.
								</p>
							</>
						)}
						<div className="integration-footer">
							<Button onClick={requestClose}>Cancel</Button>
							{onBindings && (
								<Button tone="primary" data-autofocus onClick={onBindings}>
									Change its bindings
								</Button>
							)}
						</div>
					</div>
				)}
			</Dialog>
		);
	return (
		<ConfirmByName
			title={`${verb} ${resource.name}`}
			subtitle={subtitle}
			name={resource.name}
			label={external ? "Remove database" : "Delete database"}
			busyLabel={external ? "Removing…" : "Deleting…"}
			// Still being created, or never created (its create failed), it holds nothing: a plain
			// confirm, as Undo takes it back with nothing typed. Once created it may hold data: its
			// name, typed.
			typed={!creating && !neverMade}
			action={async (confirm) => {
				if (before && !(await before())) return;
				const { job } = await registry.deleteInstance({
					project,
					environment,
					kind: resource.kind,
					name: resource.name,
					confirm,
				});
				// Deleting destroys data: it is no step of the canvas's history, and says so.
				toast(
					creating
						? `${resource.name} is deleted as soon as it is created. Until then, Keep it from its card.`
						: neverMade
							? `Deleting ${resource.name}, which was never created.`
							: external
							? `Removing ${resource.name}. The database itself is not touched. This cannot be undone.`
							: `Deleting ${resource.name}. This cannot be undone.`,
				);
				onDeleted(job !== null);
			}}
			onClose={onClose}
		>
			{creating && (
				<p className="notice">
					{resource.name} is still being created. It is deleted as soon as that finishes; until
					then you can keep it from its card.
				</p>
			)}
			{own && (
				<p className="notice">
					{resource.name} answers {resource.name} for the next deploy. Once it is gone, nothing
					answers {resource.name}, and {environment} cannot deploy until a database does.
				</p>
			)}
			{external ? (
				<p>
					Telos forgets {resource.name} in {environment} and the connection URL
					it stored.{" "}
					<strong>The database and its data are not touched.</strong>{" "}
					It keeps running wherever you run it.
				</p>
			) : neverMade ? (
				<p>
					{resource.name} was never created: its create failed, so it holds no data. Deleting it
					clears it from {environment}, and anything its create left behind at the provider.
				</p>
			) : (
				<p>
					This deletes the database {resource.name} in {environment} and
					everything stored in it.{" "}
					<strong>Its data cannot be recovered.</strong>
				</p>
			)}
		</ConfirmByName>
	);
}
