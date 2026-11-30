import type { registry } from "~telos/browser";

export type Inventory = Awaited<
	ReturnType<typeof registry.listWorkspaceConnections>
>;
export type Connection = Inventory["connections"][number];
export type Connections = Inventory["connections"];
export type ProviderChoice = Inventory["providers"][number];

export const displayName = (connection: Connection) =>
	connection.label ??
	(connection.name
		? `${connection.provider}:${connection.name}`
		: connection.provider);

/** Whether a connection can be used: its credential is on file, checked or not. */
export const usable = (connection: Connection) =>
	connection.status === "verified" || connection.status === "connected";
