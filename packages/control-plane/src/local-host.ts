import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { readLocalSecrets, writeLocalSecrets } from "telos/internal/secrets";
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
import {
	type LockTiming,
	withWorkspaceLock,
	writeFileAtomic,
} from "./local-lock.ts";

/** Stages whose secrets are the same store `telos dev` reads. */
const DEV_STAGES = new Set(["local", "dev"]);

export function stageDirectory(root: string, stage: string): string {
	return join(root, ".telos", "stages", stage);
}

/** The preview records as stored, for `previewRecordsWithReceipts` to read. */
function readStoredPreviewRecords(root: string): unknown[] {
	const stages = join(root, ".telos", "stages");
	if (!existsSync(stages)) return [];
	const previews: unknown[] = [];
	for (const stage of readdirSync(stages).sort()) {
		const path = join(stages, stage, "preview.json");
		if (existsSync(path)) previews.push(JSON.parse(readFileSync(path, "utf8")));
	}
	return previews;
}

/** The receipt stored for a stage, as written. */
function readStoredReceipt(
	root: string,
	stage: string,
): DeploymentReceipt | undefined {
	const path = join(stageDirectory(root, stage), "receipt.json");
	return existsSync(path)
		? (JSON.parse(readFileSync(path, "utf8")) as DeploymentReceipt)
		: undefined;
}

/** Every receipt stored on this machine for a project, as written. */
function readStoredReceipts(
	root: string,
	project: string,
): DeploymentReceipt[] {
	const stages = join(root, ".telos", "stages");
	if (!existsSync(stages)) return [];
	return readdirSync(stages)
		.sort()
		.flatMap((stage) => {
			const receipt = readStoredReceipt(root, stage);
			return receipt && receipt.application === project ? [receipt] : [];
		});
}

/** Where one deploy attempt's footprint is kept on this machine. */
function footprintPath(root: string, stage: string, attempt: string): string {
	return join(
		stageDirectory(root, stage),
		"footprints",
		`${encodeURIComponent(attempt)}.json`,
	);
}

/** Every footprint on this machine; it holds one project's records. */
function readFootprints(root: string): DeploymentFootprint[] {
	const stages = join(root, ".telos", "stages");
	if (!existsSync(stages)) return [];
	const footprints: DeploymentFootprint[] = [];
	for (const stage of readdirSync(stages).sort()) {
		const directory = join(stages, stage, "footprints");
		if (!existsSync(directory)) continue;
		for (const file of readdirSync(directory).sort())
			if (file.endsWith(".json"))
				footprints.push(
					decodeFootprint(
						JSON.parse(readFileSync(join(directory, file), "utf8")),
						join(directory, file),
					),
				);
	}
	return footprints;
}

function resourcePath(
	root: string,
	environment: string,
	kind: string,
	name: string,
): string {
	return join(root, ".telos", "resources", environment, `${kind}.${name}.json`);
}

function stageSecretsPath(root: string, stage: string): string {
	return join(root, ".telos", "secrets", `${stage}.json`);
}

function readStageSecrets(root: string, stage: string): Record<string, string> {
	if (DEV_STAGES.has(stage)) return readLocalSecrets(root);
	const path = stageSecretsPath(root, stage);
	return existsSync(path)
		? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string>)
		: {};
}

function writeStageSecrets(
	root: string,
	stage: string,
	secrets: Record<string, string>,
): void {
	if (DEV_STAGES.has(stage)) {
		writeLocalSecrets(root, secrets);
		return;
	}
	const path = stageSecretsPath(root, stage);
	if (Object.keys(secrets).length === 0) {
		// Nothing left: no file, rather than an empty one lingering for a destroyed stage.
		rmSync(path, { force: true });
		return;
	}
	writeFileAtomic(path, `${JSON.stringify(secrets, null, "\t")}\n`, 0o600);
	chmodSync(path, 0o600);
}

/** Every resource record on this machine: they live apart from stages, since a resource outlives the deploys that use it. */
function readResources(root: string): ResourceRecord[] {
	const directory = join(root, ".telos", "resources");
	if (!existsSync(directory)) return [];
	const stored: unknown[] = [];
	for (const stage of readdirSync(directory).sort()) {
		for (const file of readdirSync(join(directory, stage)).sort()) {
			if (!file.endsWith(".json")) continue;
			stored.push(
				JSON.parse(readFileSync(join(directory, stage, file), "utf8")),
			);
		}
	}
	return stored.map(decodeResourceInstance);
}

/** A file's text, or undefined when there is none. */
function readText(path: string): string | undefined {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/**
 * Whether the instance record at `path` decodes to `expected` (absent when
 * `expected` is). Called holding the workspace lock (`withWorkspaceLock`),
 * with the write that depends on it, so no other writer on this machine,
 * in this process or another, comes between the comparison and the write.
 */
function unchanged(
	path: string,
	expected: ResourceRecord | undefined,
): boolean {
	const text = readText(path);
	const record =
		text === undefined ? undefined : decodeResourceInstance(JSON.parse(text));
	return sameRecord(record, expected);
}

/**
 * Whether what `getPreview` reads for `name` (its stored record, else one
 * read from a receipt left without it) is `expected`. Called holding the workspace
 * lock, as `unchanged` is.
 */
function previewUnchanged(
	root: string,
	name: string,
	expected: PreviewRecord | undefined,
): boolean {
	const text = readText(join(stageDirectory(root, name), "preview.json"));
	let record: PreviewRecord | undefined;
	if (text !== undefined) record = decodePreviewRecord(JSON.parse(text));
	else {
		const receipt = readStoredReceipt(root, name);
		record = receipt ? previewRecordFromReceipt(receipt) : undefined;
	}
	return samePreview(record, expected);
}

/** Store `preview` only while what is read for its name is still `expected`: a deploy's record, or one re-saved as read. */
function writePreviewAt(
	root: string,
	preview: PreviewRecord,
	expected: PreviewRecord | undefined,
): boolean {
	if (!previewUnchanged(root, preview.name, expected)) return false;
	const path = join(stageDirectory(root, preview.name), "preview.json");
	writeFileAtomic(path, `${JSON.stringify(preview, null, "\t")}\n`);
	return true;
}

/** Remove a resource record, and its stage's directory once it holds no other. */
function removeResourceFile(path: string): void {
	rmSync(path, { force: true });
	const directory = dirname(path);
	if (existsSync(directory) && readdirSync(directory).length === 0)
		rmSync(directory, { recursive: true, force: true });
}

/** The configuration document this machine holds for a project. */
function readStoredConfig(
	root: string,
	project: string | undefined,
): StoredConfigDocument | undefined {
	if (!project) return undefined;
	const path = join(root, ".telos", "config", `${project}.json`);
	return existsSync(path)
		? (JSON.parse(readFileSync(path, "utf8")) as StoredConfigDocument)
		: undefined;
}

/**
 * The machine itself as a host: state under .telos/stages/<stage>/pulumi with
 * a generated passphrase, secrets in gitignored JSON files, receipts beside
 * the state. What every project starts with; `telos host connect` replaces it.
 *
 * Its conditional writes (`compareAndSet`, `putConfigIfUnchanged`, `putResourceIfUnchanged`,
 * `deleteResourceIfUnchanged`, `putPreviewIfUnchanged`,
 * `deletePreviewIfUnchanged`) compare and write holding the workspace lock
 * (`withWorkspaceLock`, `.telos/host.lock`), so they are exclusive across
 * every process using this directory, not only within one: of two that
 * read the same record, one writes and the other is told it changed. Each
 * replaces its file atomically (`writeFileAtomic`), so readers, which take
 * no lock, never see part of one. Setting and removing one secret rewrite
 * the stage's whole file, so they take the lock too, or a write of another
 * name in between would be lost. When the lock cannot be had within
 * `lock.waitMs`, the write fails, saying another telos process is working
 * here, and changes nothing.
 */
export function localHost(
	root: string,
	options: { readonly lock?: LockTiming } = {},
): Host {
	const exclusively = <T>(work: () => Promise<T> | T): Promise<T> =>
		withWorkspaceLock(root, work, options.lock);
	return {
		name: "local",
		describe: () => `this machine (${join(root, ".telos")})`,
		secrets: {
			compareAndSet: (_project, stage, name, expected, value) =>
				exclusively(() => {
					const current = readStageSecrets(root, stage);
					if (current[name] !== expected) return false;
					writeStageSecrets(root, stage, { ...current, [name]: value });
					return true;
				}),
			list: async (_project, stage) =>
				Object.keys(readStageSecrets(root, stage)).sort(),
			get: async (_project, stage, name) => readStageSecrets(root, stage)[name],
			set: (_project, stage, name, value) =>
				exclusively(() =>
					writeStageSecrets(root, stage, {
						...readStageSecrets(root, stage),
						[name]: value,
					}),
				),
			unset: (_project, stage, name) =>
				exclusively(() => {
					const { [name]: _removed, ...rest } = readStageSecrets(root, stage);
					writeStageSecrets(root, stage, rest);
				}),
		},
		records: {
			putReceiptIfUnchanged: (_project, receipt, expected) =>
				exclusively(() => {
					const current = readStoredReceipt(root, receipt.stage);
					if (
						current && expected
							? !sameReceipt(current, expected)
							: current !== expected
					)
						return false;
					const path = join(
						stageDirectory(root, receipt.stage),
						"receipt.json",
					);
					mkdirSync(dirname(path), { recursive: true });
					writeFileAtomic(path, `${JSON.stringify(receipt, null, "\t")}\n`);
					return true;
				}),
			getReceipt: async (_project, stage) => {
				const stored = readStoredReceipt(root, stage);
				return stored ? decodeReceipt(stored) : undefined;
			},
			deleteReceiptIfUnchanged: (_project, expected) =>
				exclusively(() => {
					const current = readStoredReceipt(root, expected.stage);
					if (!current) return true;
					if (!sameReceipt(current, expected)) return false;
					rmSync(join(stageDirectory(root, expected.stage), "receipt.json"), {
						force: true,
					});
					return true;
				}),
			listReceipts: async (project) =>
				readStoredReceipts(root, project).map(decodeReceipt),
			// One file per attempt beside the stage's receipt: `.telos/stages/<stage>/footprints/<attempt>.json`.
			putFootprint: async (_project, footprint) => {
				writeFileAtomic(
					footprintPath(root, targetStage(footprint.target), footprint.attempt),
					`${JSON.stringify(footprint, null, "\t")}\n`,
				);
			},
			listFootprints: async (_project) => readFootprints(root),
			deleteFootprint: async (_project, stage, attempt) => {
				rmSync(footprintPath(root, stage, attempt), { force: true });
				const directory = join(stageDirectory(root, stage), "footprints");
				if (existsSync(directory) && readdirSync(directory).length === 0)
					rmSync(directory, { recursive: true, force: true });
			},
			putCatalog: async (_project, fingerprint, catalog) => {
				const path = join(root, ".telos", "catalogs", `${fingerprint}.json`);
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, `${JSON.stringify(catalog, null, "\t")}\n`);
			},
			getCatalog: async (_project, fingerprint) => {
				const path = join(root, ".telos", "catalogs", `${fingerprint}.json`);
				return existsSync(path)
					? (JSON.parse(readFileSync(path, "utf8")) as unknown)
					: undefined;
			},
			putModel: async (_project, fingerprint, model) => {
				const path = join(root, ".telos", "models", `${fingerprint}.json`);
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, `${JSON.stringify(model, null, "\t")}\n`);
			},
			getModel: async (_project, fingerprint) => {
				const path = join(root, ".telos", "models", `${fingerprint}.json`);
				return existsSync(path)
					? (JSON.parse(readFileSync(path, "utf8")) as unknown)
					: undefined;
			},
			putStoryboard: async (_project, fingerprint, storyboard) => {
				const path = join(root, ".telos", "storyboards", `${fingerprint}.json`);
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, `${JSON.stringify(storyboard, null, "\t")}\n`);
			},
			getStoryboard: async (_project, fingerprint) => {
				const path = join(root, ".telos", "storyboards", `${fingerprint}.json`);
				return existsSync(path)
					? (JSON.parse(readFileSync(path, "utf8")) as unknown)
					: undefined;
			},
			// This machine holds one project's records; resource and preview records do not name it, receipts and configuration documents do.
			listProjects: async () => {
				const stages = join(root, ".telos", "stages");
				const configs = join(root, ".telos", "config");
				const projects = new Set<string>(
					existsSync(configs)
						? readdirSync(configs)
								.filter((file) => file.endsWith(".json"))
								.map((file) => file.slice(0, -".json".length))
						: [],
				);
				if (!existsSync(stages)) return [...projects].sort();
				for (const stage of readdirSync(stages)) {
					const path = join(stages, stage, "receipt.json");
					if (!existsSync(path)) continue;
					projects.add(
						(JSON.parse(readFileSync(path, "utf8")) as DeploymentReceipt)
							.application,
					);
				}
				return [...projects].sort();
			},
			getConfig: async (project) => readStoredConfig(root, project),
			putConfigIfUnchanged: (project, document, expected) =>
				exclusively(() => {
					if (
						JSON.stringify(readStoredConfig(root, project)) !==
						JSON.stringify(expected)
					)
						return false;
					const path = join(root, ".telos", "config", `${project}.json`);
					mkdirSync(dirname(path), { recursive: true });
					writeFileAtomic(path, `${JSON.stringify(document, null, "\t")}\n`);
					return true;
				}),
			listDeploys: async (project, stage) => {
				const path = join(stageDirectory(root, stage), "receipt.json");
				if (!existsSync(path)) return [];
				const receipt = JSON.parse(
					readFileSync(path, "utf8"),
				) as DeploymentReceipt;
				return receipt.application === project ? [decodeReceipt(receipt)] : [];
			},
			listPreviews: async (project) =>
				previewRecordsWithReceipts(
					readStoredPreviewRecords(root),
					readStoredReceipts(root, project),
				),
			getPreview: async (_project, name) => {
				const path = join(stageDirectory(root, name), "preview.json");
				if (existsSync(path))
					return decodePreviewRecord(JSON.parse(readFileSync(path, "utf8")));
				const receipt = readStoredReceipt(root, name);
				return receipt ? previewRecordFromReceipt(receipt) : undefined;
			},
			putPreviewIfUnchanged: (_project, preview, expected) =>
				exclusively(() => writePreviewAt(root, preview, expected)),
			deletePreviewIfUnchanged: (_project, expected) =>
				exclusively(() => {
					if (!previewUnchanged(root, expected.name, expected)) return false;
					rmSync(join(stageDirectory(root, expected.name), "preview.json"), {
						force: true,
					});
					return true;
				}),
			listResources: async (_project) => readResources(root),
			getResource: async (_project, stage, kind, name) => {
				const path = resourcePath(root, stage, kind, name);
				if (!existsSync(path)) return undefined;
				return decodeResourceInstance(JSON.parse(readFileSync(path, "utf8")));
			},
			putResourceIfUnchanged: (_project, instance, expected) => {
				const path = resourcePath(
					root,
					instanceStage(instance),
					instance.kind,
					instance.name,
				);
				return exclusively(async () => {
					if (!unchanged(path, expected)) return false;
					writeFileAtomic(
						path,
						`${JSON.stringify(decodeResourceInstance(instance), null, "\t")}\n`,
					);
					return true;
				});
			},
			deleteResourceIfUnchanged: (_project, expected) => {
				const path = resourcePath(
					root,
					instanceStage(expected),
					expected.kind,
					expected.name,
				);
				return exclusively(async () => {
					if (!unchanged(path, expected)) return false;
					removeResourceFile(path);
					return true;
				});
			},
		},
		forgetState: async (_project, stage) => {
			const directory = stageDirectory(root, stage);
			rmSync(join(directory, "pulumi"), { recursive: true, force: true });
			rmSync(join(directory, "pulumi-passphrase"), { force: true });
			if (existsSync(directory) && readdirSync(directory).length === 0)
				rmSync(directory, { recursive: true, force: true });
		},
		state: async (_project, stage) => {
			const directory = stageDirectory(root, stage);
			const backend = join(directory, "pulumi");
			mkdirSync(backend, { recursive: true });
			const passphrasePath = join(directory, "pulumi-passphrase");
			if (!existsSync(passphrasePath))
				writeFileSync(passphrasePath, randomBytes(32).toString("hex"), {
					mode: 0o600,
				});
			return {
				backendUrl: `file://${backend}`,
				env: {
					PULUMI_CONFIG_PASSPHRASE:
						process.env.PULUMI_CONFIG_PASSPHRASE ??
						readFileSync(passphrasePath, "utf8"),
				},
			};
		},
		check: async () => [
			{ name: "host", ok: true, detail: `local, ${join(root, ".telos")}` },
		],
	};
}
