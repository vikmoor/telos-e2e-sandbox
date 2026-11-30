import type { Connections } from "../connections.ts";
import { AddDatabase, type Created } from "../resources/AddDatabase.tsx";
import { DeleteResource } from "../resources/DeleteResource.tsx";
import { CopyDatabases } from "../resources/NoResources.tsx";
import type { Resource } from "../resources/status.ts";

/** A database being added, or an external one's connection URL being replaced. */
export type Adding = {
	readonly name: string;
	/** Replace the connection of a database the person already runs, rather than add one. */
	readonly change?: boolean;
};

/** The canvas's dialogs for its databases: add (or replace a URL), copy another environment's, delete. */
export function CanvasDialogs({
	project,
	environment,
	adding,
	copying,
	deleting,
	taken,
	suggestions,
	sources,
	connections,
	connectionsState,
	onClose,
	onCreated,
	onChanged,
	onDeleted,
	onBindings,
	stillHere,
}: {
	readonly project: string;
	readonly environment: string;
	readonly adding: Adding | null;
	readonly copying: boolean;
	readonly deleting: Resource | null;
	/** Names already used here. */
	readonly taken: readonly string[];
	/** Declared names nothing answers. */
	readonly suggestions: readonly string[];
	/** Environments to copy from. */
	readonly sources: readonly string[];
	readonly connections: Connections;
	readonly connectionsState: "loading" | "ready" | "error";
	readonly onClose: () => void;
	/** A database was added (or its URL replaced): what was asked for, and whether it was a URL replaced. */
	readonly onCreated: (created: Created, change: boolean) => void;
	/** Work was queued, or not, by a copy. */
	readonly onChanged: (queued: boolean) => void;
	/** The database `name` was asked to be deleted: work was queued, or not. */
	readonly onDeleted: (name: string, queued: boolean) => void;
	/** Lead to where a database's bindings are changed. */
	readonly onBindings: (name: string) => void;
	/** Whether a database is still here, read afresh before acting on it: false when it went elsewhere. */
	readonly stillHere?: ((name: string) => Promise<boolean>) | undefined;
}) {
	return (
		<>
			{adding && (
				<AddDatabase
					key={`${adding.change ? "change" : "add"}:${adding.name}`}
					project={project}
					environment={environment}
					name={adding.name}
					change={adding.change ?? false}
					taken={taken}
					suggestions={suggestions}
					connections={connections}
					connectionsState={connectionsState}
					onClose={onClose}
					onCreated={(created) => onCreated(created, adding.change ?? false)}
					{...(adding.change && stillHere ? { before: () => stillHere(adding.name) } : {})}
				/>
			)}
			{copying && (
				<CopyDatabases
					project={project}
					environment={environment}
					sources={sources}
					onClose={onClose}
					onCopied={(queued) => {
						onClose();
						onChanged(queued);
					}}
				/>
			)}
			{deleting && (
				<DeleteResource
					project={project}
					environment={environment}
					resource={deleting}
					onClose={onClose}
					{...(stillHere ? { before: () => stillHere(deleting.name) } : {})}
					onDeleted={(queued) => {
						onClose();
						onDeleted(deleting.name, queued);
					}}
					onBindings={() => {
						onClose();
						onBindings(deleting.name);
					}}
				/>
			)}
		</>
	);
}
