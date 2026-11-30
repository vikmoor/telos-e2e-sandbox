import type {
	ConfigDocument,
	StoredConfigDocument,
} from "./config-document.ts";
import type { DeploymentFootprint } from "./footprints.ts";
import type { PreviewRecord } from "./previews.ts";
import type { DeploymentReceipt } from "./receipts.ts";
import type { ResourceKind, ResourceRecord } from "./resources.ts";

/** Where Pulumi keeps a stage's state and how it encrypts secrets in it. */
export type StateLocation = {
	readonly backendUrl: string;
	/** Pulumi secrets provider such as `awskms://alias/telos?region=us-east-1`. Omit for the passphrase provider. */
	readonly secretsProvider?: string;
	/** Environment the Pulumi process needs, such as PULUMI_CONFIG_PASSPHRASE for the local backend. */
	readonly env: Readonly<Record<string, string>>;
	/** Read an object under the backend by key, for hosts whose backend is not a local directory. */
	readonly readObject?: (key: string) => Promise<string | undefined>;
};

export type HostSecrets = {
	/** Atomically replace one value only if it still matches the value read. Every host has it: the console's stores and the project index are written only through it. */
	compareAndSet(
		project: string,
		stage: string,
		name: string,
		expected: string | undefined,
		value: string,
	): Promise<boolean>;
	list(project: string, stage: string): Promise<readonly string[]>;
	get(
		project: string,
		stage: string,
		name: string,
	): Promise<string | undefined>;
	set(
		project: string,
		stage: string,
		name: string,
		value: string,
	): Promise<void>;
	unset(project: string, stage: string, name: string): Promise<void>;
};

export type HostRecords = {
	/**
	 * Store the stage's current receipt only if its current one is still
	 * `expected` (`sameReceipt`), or still none when undefined; false, with
	 * nothing written, otherwise. A deploy publishes only over the receipt it
	 * read before changing anything, so a stale deploy never overwrites a
	 * newer one's. Hosts have no unconditional receipt writer; tests use
	 * `telos/platform/fixtures`.
	 */
	putReceiptIfUnchanged(
		project: string,
		receipt: DeploymentReceipt,
		expected: DeploymentReceipt | undefined,
	): Promise<boolean>;
	getReceipt(
		project: string,
		stage: string,
	): Promise<DeploymentReceipt | undefined>;
	/** Remove the stage's current receipt only if it is still `expected`: true once none is current; false when another is. */
	deleteReceiptIfUnchanged(
		project: string,
		expected: DeploymentReceipt,
	): Promise<boolean>;
	/** The current receipt of every stage the project has deployed and not destroyed. */
	listReceipts(project: string): Promise<readonly DeploymentReceipt[]>;
	/** Store an attempt's `DeploymentFootprint` before it changes anything. Each attempt writes one once. */
	putFootprint(project: string, footprint: DeploymentFootprint): Promise<void>;
	/** Every footprint the project's stages hold, resolved or not (`outstandingFootprints` says which still count). */
	listFootprints(project: string): Promise<readonly DeploymentFootprint[]>;
	/** Remove one attempt's footprint, once a later deploy of its target completed or the target was removed. */
	deleteFootprint(
		project: string,
		stage: string,
		attempt: string,
	): Promise<void>;
	putCatalog(
		project: string,
		fingerprint: string,
		catalog: unknown,
	): Promise<void>;
	getCatalog(
		project: string,
		fingerprint: string,
	): Promise<unknown | undefined>;
	/** Optional rich domain model snapshot for one catalog fingerprint (used by Console review lenses). */
	putModel?(
		project: string,
		fingerprint: string,
		model: unknown,
	): Promise<void>;
	getModel?(project: string, fingerprint: string): Promise<unknown | undefined>;
	/** Optional test-driven storyboard trace report for one catalog fingerprint. */
	putStoryboard?(
		project: string,
		fingerprint: string,
		storyboard: unknown,
	): Promise<void>;
	getStoryboard?(
		project: string,
		fingerprint: string,
	): Promise<unknown | undefined>;
	/** Every project the host holds any records for. A name here may own nothing now; it says where to look. */
	listProjects(): Promise<readonly string[]>;
	/** A stage's receipts newest first: its history where the host keeps one, else just the current receipt. */
	listDeploys(
		project: string,
		stage: string,
	): Promise<readonly DeploymentReceipt[]>;
	/** The project's environments document, in whatever version it was stored; callers upgrade. */
	getConfig(project: string): Promise<StoredConfigDocument | undefined>;
	/** Store `document` only if the stored document is still `expected` (nothing, when undefined); whether it was written. */
	putConfigIfUnchanged(
		project: string,
		document: ConfigDocument,
		expected: StoredConfigDocument | undefined,
	): Promise<boolean>;
	/** The project's live previews: its records, and one read from each receipt left without one (`previewRecordsWithReceipts`). */
	listPreviews(project: string): Promise<readonly PreviewRecord[]>;
	/** One preview: its record, or one read from its receipt when it has none (`previewRecordFromReceipt`). */
	getPreview(project: string, name: string): Promise<PreviewRecord | undefined>;
	/**
	 * Store `preview` only if what `getPreview` reads is still `expected`
	 * (`samePreview`), or still nothing when undefined; false, with nothing
	 * written, otherwise. Every write of a preview record is one of these,
	 * so its base and resource decisions are never overwritten by a writer
	 * that read something else.
	 */
	putPreviewIfUnchanged(
		project: string,
		preview: PreviewRecord,
		expected: PreviewRecord | undefined,
	): Promise<boolean>;
	/** Delete the preview's record only if what `getPreview` reads is still `expected`; false, with nothing removed, otherwise. */
	deletePreviewIfUnchanged(
		project: string,
		expected: PreviewRecord,
	): Promise<boolean>;
	/** Every resource instance the project has, decoded with `decodeResourceInstance`. */
	listResources(project: string): Promise<readonly ResourceRecord[]>;
	/** One instance by the stage it is filed under: its owner's name (`targetStage`). */
	getResource(
		project: string,
		stage: string,
		kind: ResourceKind,
		name: string,
	): Promise<ResourceRecord | undefined>;
	/**
	 * Store `instance` only if the record filed where it goes is still
	 * `expected` (`sameRecord`), or still absent when undefined; false, with
	 * nothing written, otherwise. Of two transitions that read the same
	 * record, one wins. Hosts have no unconditional writer of instances;
	 * tests use `withFixtures` (`telos/platform/fixtures`).
	 */
	putResourceIfUnchanged(
		project: string,
		instance: ResourceRecord,
		expected: ResourceRecord | undefined,
	): Promise<boolean>;
	/** Delete `expected` only if it is still the record on file (`sameRecord`); false, with nothing removed, otherwise. */
	deleteResourceIfUnchanged(
		project: string,
		expected: ResourceRecord,
	): Promise<boolean>;
};

export type HostCheck = {
	readonly name: string;
	readonly ok: boolean;
	readonly detail: string;
};

/** Where telos keeps state, stage secrets, and records between deploys: this machine, or an AWS account. */
export interface Host {
	readonly name: string;
	describe(): string;
	readonly secrets: HostSecrets;
	readonly records: HostRecords;
	state(project: string, stage: string): Promise<StateLocation>;
	/** Remove what `state` kept for a stack that no longer exists: its history and backups. */
	forgetState?(project: string, stage: string): Promise<void>;
	/** Reachability and identity checks for `telos doctor`. */
	check(): Promise<readonly HostCheck[]>;
}
