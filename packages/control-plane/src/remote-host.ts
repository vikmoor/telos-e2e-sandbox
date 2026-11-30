import type {
	ConfigDocument,
	DeploymentFootprint,
	DeploymentReceipt,
	Host,
	HostCheck,
	PreviewRecord,
	ResourceKind,
	ResourceRecord,
	StateLocation,
	StoredConfigDocument,
} from "telos/platform";

export type RemoteHostOptions = {
	/** Base URL of the Telos Control Plane API (e.g. `https://console.telos.dev/api`). */
	readonly apiUrl: string;
	/** Short-lived, job-scoped bearer token minted by the Control Plane (`TELOS_JOB_TOKEN`). */
	readonly token: string;
	/** Optional custom fetch implementation for tests. */
	readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>;
};

type RpcResponse<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: string; readonly code?: string };

/**
 * A `Host` backed by the hosted Telos Control Plane Runner API (`/runner/rpc`).
 * Every runner (AWS CodeBuild, GitHub Actions, self-hosted container) uses this
 * transport with a single-use, job-scoped bearer token so runners never need
 * direct credentials to Telos's Postgres database or other workspaces' data.
 */
export function remoteHost(options: RemoteHostOptions): Host {
	const baseUrl = options.apiUrl.replace(/\/$/u, "");
	const transport = options.fetch ?? globalThis.fetch;

	async function rpc<T>(method: string, args: readonly unknown[]): Promise<T> {
		const response = await transport(`${baseUrl}/runner/rpc`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${options.token}`,
			},
			body: JSON.stringify({ method, args }),
		});
		const text = await response.text();
		let parsed: RpcResponse<T> | undefined;
		try {
			parsed = JSON.parse(text) as RpcResponse<T>;
		} catch {
			parsed = undefined;
		}
		if (!response.ok || !parsed || !parsed.ok) {
			const detail =
				parsed && !parsed.ok ? parsed.error : text || `HTTP ${response.status}`;
			throw new Error(`Telos Runner API (${method}): ${detail}`);
		}
		return parsed.value;
	}

	async function rpcOptional<T>(
		method: string,
		args: readonly unknown[],
	): Promise<T | undefined> {
		const value = await rpc<T | null>(method, args);
		return value === null ? undefined : value;
	}

	return {
		name: "remote",
		describe: () => `Telos Control Plane (${baseUrl})`,
		secrets: {
			compareAndSet: (project, stage, name, expected, value) =>
				rpc<boolean>("secrets.compareAndSet", [
					project,
					stage,
					name,
					expected ?? null,
					value,
				]),
			list: (project, stage) =>
				rpc<readonly string[]>("secrets.list", [project, stage]),
			get: (project, stage, name) =>
				rpcOptional<string>("secrets.get", [project, stage, name]),
			set: (project, stage, name, value) =>
				rpc<void>("secrets.set", [project, stage, name, value]),
			unset: (project, stage, name) =>
				rpc<void>("secrets.unset", [project, stage, name]),
		},
		records: {
			putConfigIfUnchanged: (
				project: string,
				document: ConfigDocument,
				expected: StoredConfigDocument | undefined,
			) =>
				rpc<boolean>("records.putConfigIfUnchanged", [
					project,
					document,
					expected ?? null,
				]),
			getConfig: (project) =>
				rpcOptional<StoredConfigDocument>("records.getConfig", [project]),
			putReceiptIfUnchanged: (
				project: string,
				receipt: DeploymentReceipt,
				expected: DeploymentReceipt | undefined,
			) =>
				rpc<boolean>("records.putReceiptIfUnchanged", [
					project,
					receipt,
					expected ?? null,
				]),
			getReceipt: (project, stage) =>
				rpcOptional<DeploymentReceipt>("records.getReceipt", [project, stage]),
			deleteReceiptIfUnchanged: (project, expected) =>
				rpc<boolean>("records.deleteReceiptIfUnchanged", [project, expected]),
			listReceipts: (project) =>
				rpc<readonly DeploymentReceipt[]>("records.listReceipts", [project]),
			listDeploys: (project, stage) =>
				rpc<readonly DeploymentReceipt[]>("records.listDeploys", [
					project,
					stage,
				]),
			putFootprint: (project: string, footprint: DeploymentFootprint) =>
				rpc<void>("records.putFootprint", [project, footprint]),
			listFootprints: (project) =>
				rpc<readonly DeploymentFootprint[]>("records.listFootprints", [
					project,
				]),
			deleteFootprint: (project, stage, attempt) =>
				rpc<void>("records.deleteFootprint", [project, stage, attempt]),
			putCatalog: (project, fingerprint, catalog) =>
				rpc<void>("records.putCatalog", [project, fingerprint, catalog]),
			getCatalog: (project, fingerprint) =>
				rpcOptional<unknown>("records.getCatalog", [project, fingerprint]),
			putModel: (project, fingerprint, model) =>
				rpc<void>("records.putModel", [project, fingerprint, model]),
			getModel: (project, fingerprint) =>
				rpcOptional<unknown>("records.getModel", [project, fingerprint]),
			putStoryboard: (project, fingerprint, storyboard) =>
				rpc<void>("records.putStoryboard", [project, fingerprint, storyboard]),
			getStoryboard: (project, fingerprint) =>
				rpcOptional<unknown>("records.getStoryboard", [project, fingerprint]),
			listProjects: () => rpc<readonly string[]>("records.listProjects", []),
			listPreviews: (project) =>
				rpc<readonly PreviewRecord[]>("records.listPreviews", [project]),
			getPreview: (project, name) =>
				rpcOptional<PreviewRecord>("records.getPreview", [project, name]),
			putPreviewIfUnchanged: (
				project: string,
				preview: PreviewRecord,
				expected: PreviewRecord | undefined,
			) =>
				rpc<boolean>("records.putPreviewIfUnchanged", [
					project,
					preview,
					expected ?? null,
				]),
			deletePreviewIfUnchanged: (project, expected) =>
				rpc<boolean>("records.deletePreviewIfUnchanged", [project, expected]),
			listResources: (project) =>
				rpc<readonly ResourceRecord[]>("records.listResources", [project]),
			getResource: (project, stage, kind: ResourceKind, name) =>
				rpcOptional<ResourceRecord>("records.getResource", [
					project,
					stage,
					kind,
					name,
				]),
			putResourceIfUnchanged: (
				project: string,
				instance: ResourceRecord,
				expected: ResourceRecord | undefined,
			) =>
				rpc<boolean>("records.putResourceIfUnchanged", [
					project,
					instance,
					expected ?? null,
				]),
			deleteResourceIfUnchanged: (project, expected) =>
				rpc<boolean>("records.deleteResourceIfUnchanged", [project, expected]),
		},
		state: async (project, stage): Promise<StateLocation> => {
			const location = await rpc<Omit<StateLocation, "readObject">>("state", [
				project,
				stage,
			]);
			return {
				...location,
				readObject: (key: string) =>
					rpcOptional<string>("state.readObject", [project, stage, key]),
			};
		},
		forgetState: (project, stage) => rpc<void>("forgetState", [project, stage]),
		check: () => rpc<readonly HostCheck[]>("check", []),
	};
}
