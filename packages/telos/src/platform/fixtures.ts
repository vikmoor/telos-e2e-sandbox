/**
 * Test fixtures for a host's records: writes that set a record up as a
 * test needs it, whatever is on file. Telos's own writers never write
 * unconditionally (`putResourceIfUnchanged`, `putIfClaimed`,
 * `putPreviewIfUnchanged`, and their deletes), so the production
 * `HostRecords` has no such method; a test adds them to any host here,
 * built on those conditional writes.
 */
import type {
	ConfigDocument,
	DeploymentReceipt,
	Host,
	HostRecords,
	PreviewRecord,
} from "./index.ts";
import { readCommittedAccess } from "./resource-access.ts";
import type {
	DatabaseAccess,
	ExternalInstance,
	ManagedInstance,
	ResourceInstanceRef,
	ResourceKind,
	ResourceRecord,
} from "./resources.ts";
import { instanceStage } from "./resources.ts";

/** An instance of Telos's own, as a fixture takes it: `source` may be left out. */
type WithoutSource<T> = T extends unknown
	? Omit<T, "source"> & { readonly source?: "telos" }
	: never;

/** What a fixture stores: any record a writer writes, an instance of Telos's own with or without its `source`. */
export type FixtureInstance = ExternalInstance | WithoutSource<ManagedInstance>;

export type FixtureRecords = {
	/** Store `instance` over whatever is filed where it goes. */
	putResource(project: string, instance: FixtureInstance): Promise<void>;
	/** Remove whatever is filed under `stage` for the instance, if anything. */
	deleteResource(
		project: string,
		stage: string,
		kind: ResourceKind,
		name: string,
	): Promise<void>;
	/** Store `preview` over whatever record its name has. */
	putPreview(project: string, preview: PreviewRecord): Promise<void>;
	/** Remove the preview's stored record, if any. */
	deletePreview(project: string, name: string): Promise<void>;
	/** Remove the stage's current receipt, if any (`deleteStoredReceipt`). */
	deleteReceipt(project: string, stage: string): Promise<void>;
	/** Store `document` over whatever config document the project has. */
	putConfig(project: string, document: ConfigDocument): Promise<void>;
};

const ATTEMPTS = 5;

/** `host`, its records with the fixture writers added. */
export function withFixtures<H extends Host>(
	host: H,
): H & { readonly records: H["records"] & FixtureRecords } {
	const records = host.records;
	const fixtures: FixtureRecords = {
		putResource: async (project, given) => {
			const instance: ResourceRecord =
				given.source === "external" ? given : { ...given, source: "telos" };
			for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
				const current = await records.getResource(
					project,
					instanceStage(instance),
					instance.kind,
					instance.name,
				);
				if (await records.putResourceIfUnchanged(project, instance, current))
					return;
			}
			throw new Error(`Fixture: could not store ${instance.name}.`);
		},
		deleteResource: async (project, stage, kind, name) => {
			for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
				const current = await records.getResource(project, stage, kind, name);
				if (!current) return;
				if (await records.deleteResourceIfUnchanged(project, current)) return;
			}
			throw new Error(`Fixture: could not delete ${name}.`);
		},
		putPreview: async (project, preview) => {
			for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
				const current = await records.getPreview(project, preview.name);
				// A test's setup: stored as given, as every record is.
				if (
					await records.putPreviewIfUnchanged(
						project,
						preview as PreviewRecord,
						current,
					)
				)
					return;
			}
			throw new Error(`Fixture: could not store preview ${preview.name}.`);
		},
		deletePreview: async (project, name) => {
			for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
				const current = await records.getPreview(project, name);
				if (!current) return;
				if (await records.deletePreviewIfUnchanged(project, current)) return;
			}
			throw new Error(`Fixture: could not delete preview ${name}.`);
		},
		deleteReceipt: (project, stage) =>
			deleteStoredReceipt(records, project, stage),
		putConfig: async (project, document) => {
			for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
				const current = await records.getConfig(project);
				if (await records.putConfigIfUnchanged(project, document, current))
					return;
			}
			throw new Error(`Fixture: could not store the config of ${project}.`);
		},
	};
	return { ...host, records: { ...records, ...fixtures } };
}

/**
 * Store `receipt` over whatever receipt its stage has. Telos's own writer
 * publishes only over the receipt it read (`putReceiptIfUnchanged`); this
 * is that writer, over what is current.
 */
export async function putStoredReceipt(
	records: Pick<HostRecords, "getReceipt" | "putReceiptIfUnchanged">,
	project: string,
	receipt: DeploymentReceipt,
): Promise<void> {
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		const current = await records.getReceipt(project, receipt.stage);
		if (await records.putReceiptIfUnchanged(project, receipt, current)) return;
	}
	throw new Error(`Fixture: could not store the receipt of ${receipt.stage}.`);
}

/** Remove whatever receipt is current for `stage`, if any. */
export async function deleteStoredReceipt(
	records: Pick<HostRecords, "getReceipt" | "deleteReceiptIfUnchanged">,
	project: string,
	stage: string,
): Promise<void> {
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		const current = await records.getReceipt(project, stage);
		if (!current) return;
		if (await records.deleteReceiptIfUnchanged(project, current)) return;
	}
	throw new Error(`Fixture: could not delete the receipt of ${stage}.`);
}

/** The access the record on file for `ref` was committed with, or undefined. */
export async function readResourceAccess(
	host: Host,
	project: string,
	ref: ResourceInstanceRef,
): Promise<DatabaseAccess | undefined> {
	const access = (await readCommittedAccess(host, project, ref))?.access;
	return access && !("kind" in access) ? access : undefined;
}
