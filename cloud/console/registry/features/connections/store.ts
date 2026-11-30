import { clock } from "telos/clock";
import {
	type ConnectionOf,
	deleteConnection,
	type GitHubAppCredential,
	type GitHubInstallation,
	listConnections,
	type NewConnection,
	type ReadConnection,
	readConnection,
	type UsableConnection,
	usableConnection,
	writeConnection,
} from "telos/platform";
import { hostPort } from "~registry/ports/host/host.port.ts";

/** Only current workspace provider records; upgrades happen at the migration boundary. */
export const connections = {
	ready: async (): Promise<void> => {},
	list: (): Promise<readonly ReadConnection[]> => listConnections(hostPort),
	get: (id: string): Promise<ReadConnection | undefined> =>
		readConnection(hostPort, id),
	put: (connection: NewConnection): Promise<void> =>
		writeConnection(hostPort, connection),
	remove: (id: string): Promise<void> => deleteConnection(hostPort, id),
	reset: (): void => {},
};

export const GITHUB_ID = "github";

type GitHubApp = NonNullable<GitHubAppCredential["app"]>;

/** The `github` record, when it is a GitHub App connection; an invalid record there is written over by the next setup step. */
async function githubRecord(): Promise<ConnectionOf<"github"> | undefined> {
	const record = await connections.get(GITHUB_ID);
	return record?.status !== "invalid" && record?.provider === "github"
		? record
		: undefined;
}

/** The GitHub App the console registered, kept as the workspace's `github` connection. */
export const githubStore = {
	connection: () => connections.get(GITHUB_ID),
	/** The connection when it can be used: its App registered, so it can mint installation tokens. */
	async usable(): Promise<
		Extract<UsableConnection, { readonly provider: "github" }> | undefined
	> {
		const usable = usableConnection(await connections.get(GITHUB_ID));
		return usable?.provider === "github" ? usable : undefined;
	},
	async credential(): Promise<GitHubAppCredential | undefined> {
		return (await githubRecord())?.credential;
	},
	async app(): Promise<GitHubApp | undefined> {
		return (await githubStore.credential())?.app;
	},
	async installation(): Promise<GitHubInstallation | undefined> {
		return (await githubStore.credential())?.installation;
	},
	async manifestState(): Promise<string | undefined> {
		return (await githubStore.credential())?.setupState;
	},
	async saveManifestState(state: string): Promise<void> {
		const current = await githubRecord();
		const credential: GitHubAppCredential = current
			? { ...current.credential, setupState: state }
			: { type: "github-app", setupState: state };
		const fields = {
			id: GITHUB_ID,
			provider: "github",
			createdAt: current?.createdAt ?? clock.iso(),
			...(current?.verifiedAt ? { verifiedAt: current.verifiedAt } : {}),
		} as const;
		const { app } = credential;
		// Its status kept, where its credential bears it out: verified or connected only with the App.
		await connections.put(
			app && (current?.status === "verified" || current?.status === "connected")
				? {
						...fields,
						status: current.status,
						credential: { ...credential, app },
					}
				: {
						...fields,
						status: current?.status === "failed" ? "failed" : "pending",
						credential,
					},
		);
	},
	async saveApp(app: GitHubApp): Promise<void> {
		const current = await githubRecord();
		const installation = current?.credential.installation;
		await connections.put({
			id: GITHUB_ID,
			provider: "github",
			status: installation ? "verified" : "connected",
			createdAt: current?.createdAt ?? clock.iso(),
			...(installation ? { verifiedAt: installation.at } : {}),
			credential: {
				type: "github-app",
				app,
				...(installation ? { installation } : {}),
			},
		});
	},
	async saveInstallation(installation: GitHubInstallation): Promise<void> {
		const current = await githubRecord();
		const credential = current?.credential ?? { type: "github-app" as const };
		const { setupState: _done, app, ...rest } = credential;
		const fields = {
			id: GITHUB_ID,
			provider: "github",
			createdAt: current?.createdAt ?? clock.iso(),
			verifiedAt: installation.at,
		} as const;
		await connections.put(
			app
				? {
						...fields,
						status: "verified",
						credential: { ...rest, app, installation },
					}
				: {
						...fields,
						status: "pending",
						credential: { ...rest, installation },
					},
		);
	},
	forget: () => connections.remove(GITHUB_ID),
};
