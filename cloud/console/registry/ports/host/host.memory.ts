import {
	type DeploymentFootprint,
	type DeploymentReceipt,
	decodeFootprint,
	decodePreviewRecord,
	decodeReceipt,
	decodeResourceInstance,
	type Host,
	instanceStage,
	type PreviewRecord,
	previewRecordFromReceipt,
	previewRecordsWithReceipts,
	type ResourceRecord,
	type StoredConfigDocument,
	samePreview,
	sameReceipt,
	sameRecord,
	targetStage,
} from "telos/platform";
import { type FixtureRecords, withFixtures } from "telos/platform/fixtures";

/** A memory host's records, with what tests set up records with (`withFixtures`). */
type MemoryHost = Host & {
	readonly records: Host["records"] & FixtureRecords;
};

/**
 * A host in memory: what tests and a bare `telos dev` read and write. Its
 * records take the test fixtures' unconditional writes too
 * (`withFixtures`); the console reads it only as a `Host`, which has none.
 */
export function memoryHost(): MemoryHost {
	return withFixtures(bareMemoryHost());
}

function bareMemoryHost(): Host {
	const secrets = new Map<string, Map<string, string>>();
	const current = new Map<string, DeploymentReceipt>();
	const history = new Map<string, DeploymentReceipt[]>();
	const catalogs = new Map<string, unknown>();
	const models = new Map<string, unknown>();
	const storyboards = new Map<string, unknown>();
	const configs = new Map<string, StoredConfigDocument>();
	/** As stored, read through `decodePreviewRecord`. */
	const previews = new Map<string, unknown>();
	/** As stored, read through `decodeResourceInstance`. */
	const resources = new Map<string, unknown>();
	/** Per `<project>/<stage>/<attempt>`. */
	const footprints = new Map<string, DeploymentFootprint>();
	const key = (project: string, stage: string) => `${project}/${stage}`;
	const storedPreviews = (project: string) =>
		[...previews.entries()]
			.filter(([id]) => id.startsWith(`${project}/`))
			.map(([, preview]) => preview);
	const previewRecord = (stored: unknown) =>
		stored === undefined ? undefined : decodePreviewRecord(stored);
	const listResources = (project: string) =>
		[...resources.entries()]
			.filter(([id]) => id.startsWith(`${project}/`))
			.map(([, stored]) => decodeResourceInstance(stored))
			.sort(
				(a, b) =>
					instanceStage(a).localeCompare(instanceStage(b)) ||
					a.name.localeCompare(b.name),
			);
	const resourceId = (
		project: string,
		record: { readonly kind: string; readonly name: string },
		stage: string,
	) => key(project, `${stage}/${record.kind}.${record.name}`);
	/** Whether the record stored under `id` is `expected`. */
	const unchanged = (id: string, expected: ResourceRecord | undefined) => {
		const stored = resources.get(id);
		return sameRecord(
			stored ? decodeResourceInstance(stored) : undefined,
			expected,
		);
	};
	/** Whether what `getPreview` reads for `name` is still `expected`; read synchronously, so the write that follows cannot interleave with another. */
	const previewUnchanged = (
		project: string,
		name: string,
		expected: PreviewRecord | undefined,
	) => {
		const stored = current.get(key(project, name));
		const record =
			previewRecord(previews.get(key(project, name))) ??
			(stored ? previewRecordFromReceipt(stored) : undefined);
		return samePreview(record, expected);
	};
	/** Store `preview` only while what is read for its name is still `expected`: a deploy's record, or one re-saved as read. */
	const writePreview = (
		project: string,
		preview: PreviewRecord,
		expected: PreviewRecord | undefined,
	): boolean => {
		if (!previewUnchanged(project, preview.name, expected)) return false;
		previews.set(key(project, preview.name), preview);
		return true;
	};
	const projectOf = (id: string) => id.slice(0, id.indexOf("/"));
	const storedReceipts = (project: string) =>
		[...current.entries()]
			.filter(([id]) => id.startsWith(`${project}/`))
			.map(([, receipt]) => receipt);
	const listPreviews = (project: string) =>
		previewRecordsWithReceipts(
			storedPreviews(project),
			storedReceipts(project),
		).sort((a, b) => a.name.localeCompare(b.name));
	const stageSecrets = (project: string, stage: string) => {
		const id = key(project, stage);
		let map = secrets.get(id);
		if (!map) {
			map = new Map();
			secrets.set(id, map);
		}
		return map;
	};
	return {
		name: "memory",
		describe: () => "in memory",
		secrets: {
			compareAndSet: async (project, stage, name, expected, value) => {
				const values = stageSecrets(project, stage);
				if (values.get(name) !== expected) return false;
				values.set(name, value);
				return true;
			},
			list: async (project, stage) =>
				[...stageSecrets(project, stage).keys()].sort(),
			get: async (project, stage, name) =>
				stageSecrets(project, stage).get(name),
			set: async (project, stage, name, value) => {
				stageSecrets(project, stage).set(name, value);
			},
			unset: async (project, stage, name) => {
				stageSecrets(project, stage).delete(name);
			},
		},
		records: {
			putConfigIfUnchanged: async (project, document, expected) => {
				if (JSON.stringify(configs.get(project)) !== JSON.stringify(expected))
					return false;
				configs.set(project, document);
				return true;
			},
			putReceiptIfUnchanged: async (project, receipt, expected) => {
				const id = key(project, receipt.stage);
				const now = current.get(id);
				if (now && expected ? !sameReceipt(now, expected) : now !== expected)
					return false;
				current.set(id, receipt);
				history.set(id, [receipt, ...(history.get(id) ?? [])]);
				return true;
			},
			getReceipt: async (project, stage) => {
				const stored = current.get(key(project, stage));
				return stored ? decodeReceipt(stored) : undefined;
			},
			deleteReceiptIfUnchanged: async (project, expected) => {
				const id = key(project, expected.stage);
				const now = current.get(id);
				if (now && !sameReceipt(now, expected)) return false;
				current.delete(id);
				return true;
			},
			listReceipts: async (project) =>
				[...current.entries()]
					.filter(([id]) => id.startsWith(`${project}/`))
					.map(([, receipt]) => decodeReceipt(receipt))
					.sort((a, b) => a.stage.localeCompare(b.stage)),
			putFootprint: async (project, footprint) => {
				footprints.set(
					key(project, `${targetStage(footprint.target)}/${footprint.attempt}`),
					structuredClone(footprint),
				);
			},
			listFootprints: async (project) =>
				[...footprints.entries()]
					.filter(([id]) => id.startsWith(`${project}/`))
					.map(([id, footprint]) =>
						decodeFootprint(structuredClone(footprint), `memory:${id}`),
					),
			deleteFootprint: async (project, stage, attempt) => {
				footprints.delete(key(project, `${stage}/${attempt}`));
			},
			putCatalog: async (project, fingerprint, catalog) => {
				catalogs.set(key(project, fingerprint), catalog);
			},
			getCatalog: async (project, fingerprint) =>
				catalogs.get(key(project, fingerprint)),
			putModel: async (project, fingerprint, model) => {
				models.set(key(project, fingerprint), model);
			},
			getModel: async (project, fingerprint) =>
				models.get(key(project, fingerprint)),
			putStoryboard: async (project, fingerprint, storyboard) => {
				storyboards.set(key(project, fingerprint), storyboard);
			},
			getStoryboard: async (project, fingerprint) =>
				storyboards.get(key(project, fingerprint)),
			listProjects: async () =>
				[
					...new Set([
						...[...history.values()].flat().map((r) => r.application),
						...[...configs.keys()],
						...[...previews.keys()].map(projectOf),
						...[...resources.keys()].map(projectOf),
						...[...footprints.keys()].map(projectOf),
					]),
				].sort(),
			listDeploys: async (project, stage) =>
				(history.get(key(project, stage)) ?? []).map(decodeReceipt),
			getConfig: async (project) => configs.get(project),
			listPreviews: async (project) => listPreviews(project),
			getPreview: async (project, name) => {
				const stored = current.get(key(project, name));
				return (
					previewRecord(previews.get(key(project, name))) ??
					(stored ? previewRecordFromReceipt(stored) : undefined)
				);
			},
			putPreviewIfUnchanged: async (project, preview, expected) =>
				writePreview(project, preview, expected),
			deletePreviewIfUnchanged: async (project, expected) => {
				if (!previewUnchanged(project, expected.name, expected)) return false;
				previews.delete(key(project, expected.name));
				return true;
			},
			listResources: async (project) => listResources(project),
			getResource: async (project, stage, kind, name) => {
				const stored = resources.get(key(project, `${stage}/${kind}.${name}`));
				if (!stored) return undefined;
				return decodeResourceInstance(stored);
			},
			putResourceIfUnchanged: async (project, instance, expected) => {
				const id = resourceId(project, instance, instanceStage(instance));
				if (!unchanged(id, expected)) return false;
				// Checked as every host checks a record it writes, and stored as it is.
				resources.set(
					id,
					JSON.parse(JSON.stringify(decodeResourceInstance(instance))),
				);
				return true;
			},
			deleteResourceIfUnchanged: async (project, expected) => {
				const id = resourceId(project, expected, instanceStage(expected));
				if (!unchanged(id, expected)) return false;
				resources.delete(id);
				return true;
			},
		},
		state: async () => ({ backendUrl: "file:///dev/null", env: {} }),
		check: async () => [{ name: "host", ok: true, detail: "in memory" }],
	};
}
