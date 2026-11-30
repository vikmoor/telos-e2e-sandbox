import {
	CreateAliasCommand,
	CreateKeyCommand,
	DescribeKeyCommand,
} from "@aws-sdk/client-kms";
import {
	type BucketLocationConstraint,
	CreateBucketCommand,
	DeleteObjectCommand,
	GetObjectCommand,
	HeadBucketCommand,
	ListObjectsV2Command,
	PutBucketVersioningCommand,
	PutObjectCommand,
	PutPublicAccessBlockCommand,
} from "@aws-sdk/client-s3";
import { GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import {
	type DeploymentFootprint,
	type DeploymentReceipt,
	decodeFootprint,
	decodePreviewRecord,
	decodeReceipt,
	decodeResourceInstance,
	type Host,
	type HostCheck,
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
	type AwsClients,
	awsClients,
	effectiveProfile,
	isAwsError,
} from "./clients.ts";

export type AwsHostOptions = {
	readonly account: string;
	readonly region: string;
	/** Defaults to telos-<account>-<region>. */
	readonly bucket?: string;
	/** KMS alias used as Pulumi's secrets provider. Defaults to alias/telos. */
	readonly kmsAlias?: string;
	readonly profile?: string;
	/** Injected for tests. */
	readonly clients?: AwsClients;
};

export function defaultBucketName(account: string, region: string): string {
	return `telos-${account}-${region}`;
}

/** Where one deploy attempt's footprint is kept. */
const footprintKey = (project: string, stage: string, attempt: string) =>
	`footprints/${project}/${stage}/${encodeURIComponent(attempt)}.json`;

/** One object per stage holding every secret, encrypted with the host's KMS key. */
const secretsKey = (project: string, stage: string) =>
	`secrets/${project}/${stage}.json`;

type SecretsFile = {
	readonly version: 1;
	readonly secrets: Readonly<Record<string, string>>;
};

async function readObject(
	clients: AwsClients,
	bucket: string,
	key: string,
): Promise<{ readonly body: string; readonly etag?: string } | undefined> {
	try {
		const result = await clients.s3.send(
			new GetObjectCommand({ Bucket: bucket, Key: key }),
		);
		return {
			body: await result.Body.transformToString(),
			...(typeof result.ETag === "string" ? { etag: result.ETag } : {}),
		};
	} catch (error) {
		if (isAwsError(error, "NoSuchKey", "NotFound")) return undefined;
		throw error;
	}
}

/** The next path segment under `prefix`, for every object there: the "directories" of a flat bucket. */
async function listPrefixes(
	clients: AwsClients,
	bucket: string,
	prefix: string,
): Promise<readonly string[]> {
	const names: string[] = [];
	let token: string | undefined;
	do {
		const page = (await clients.s3.send(
			new ListObjectsV2Command({
				Bucket: bucket,
				Prefix: prefix,
				Delimiter: "/",
				...(token ? { ContinuationToken: token } : {}),
			}),
		)) as {
			CommonPrefixes?: readonly { Prefix?: string }[];
			NextContinuationToken?: string;
		};
		for (const common of page.CommonPrefixes ?? []) {
			const name = common.Prefix?.slice(prefix.length).replace(/\/$/u, "");
			if (name) names.push(name);
		}
		token = page.NextContinuationToken;
	} while (token);
	return names.sort();
}

/** Every object key under `prefix`. */
async function listKeys(
	clients: AwsClients,
	bucket: string,
	prefix: string,
): Promise<readonly string[]> {
	const keys: string[] = [];
	let token: string | undefined;
	do {
		const page = (await clients.s3.send(
			new ListObjectsV2Command({
				Bucket: bucket,
				Prefix: prefix,
				...(token ? { ContinuationToken: token } : {}),
			}),
		)) as {
			Contents?: readonly { Key?: string }[];
			NextContinuationToken?: string;
		};
		for (const object of page.Contents ?? [])
			if (object.Key) keys.push(object.Key);
		token = page.NextContinuationToken;
	} while (token);
	return keys;
}

async function readSecrets(
	clients: AwsClients,
	bucket: string,
	key: string,
): Promise<{
	readonly secrets: Readonly<Record<string, string>>;
	readonly etag?: string;
}> {
	const object = await readObject(clients, bucket, key);
	if (!object) return { secrets: {} };
	const file = JSON.parse(object.body) as SecretsFile;
	return {
		secrets: file.secrets ?? {},
		...(object.etag ? { etag: object.etag } : {}),
	};
}

const CONFLICT_RETRIES = 3;

/**
 * Read-modify-write the stage's secrets object. The write is conditional on
 * the ETag read, so two concurrent edits cannot lose each other's change; a
 * lost race re-reads and retries.
 */
async function updateSecrets(
	clients: AwsClients,
	bucket: string,
	kmsAlias: string,
	key: string,
	change: (
		current: Readonly<Record<string, string>>,
	) => Readonly<Record<string, string>>,
): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		const current = await readSecrets(clients, bucket, key);
		const next = change(current.secrets);
		const file: SecretsFile = { version: 1, secrets: next };
		try {
			if (Object.keys(next).length === 0) {
				// Nothing left to keep: no object, rather than an empty one lingering for a stage that is gone.
				if (current.etag)
					await clients.s3.send(
						new DeleteObjectCommand({
							Bucket: bucket,
							Key: key,
							IfMatch: current.etag,
						}),
					);
				return;
			}
			await clients.s3.send(
				new PutObjectCommand({
					Bucket: bucket,
					Key: key,
					Body: `${JSON.stringify(file, null, "\t")}\n`,
					ContentType: "application/json",
					ServerSideEncryption: "aws:kms",
					SSEKMSKeyId: kmsAlias,
					...(current.etag ? { IfMatch: current.etag } : { IfNoneMatch: "*" }),
				}),
			);
			return;
		} catch (error) {
			if (
				!isAwsError(
					error,
					"PreconditionFailed",
					"ConditionalRequestConflict",
				) ||
				attempt >= CONFLICT_RETRIES
			)
				throw error;
		}
	}
}

/**
 * An AWS account as the host: Pulumi state in S3 with a KMS secrets
 * provider, and stage secrets, receipts, and catalogs in the same bucket.
 * Each stage's secrets are one object encrypted with that KMS key. Identity
 * is whatever credentials the CLI runs with.
 */
function profileEnv(configured?: string): Readonly<Record<string, string>> {
	const profile = effectiveProfile(configured);
	return profile ? { AWS_PROFILE: profile } : {};
}

/** An AWS host with its settings readable, for commands that build on the same account. */
export type AwsHost = Host & {
	readonly aws: {
		readonly account: string;
		readonly region: string;
		readonly bucket: string;
		readonly kmsAlias: string;
		readonly profile?: string;
	};
};

export function awsHost(options: AwsHostOptions): AwsHost {
	const bucket =
		options.bucket ?? defaultBucketName(options.account, options.region);
	const kmsAlias = options.kmsAlias ?? "alias/telos";
	const clients =
		options.clients ?? awsClients(options.region, options.profile);
	const readConfig = async (
		project: string,
	): Promise<StoredConfigDocument | undefined> => {
		const object = await readObject(
			clients,
			bucket,
			`config/${project}/current.json`,
		);
		return object
			? (JSON.parse(object.body) as StoredConfigDocument)
			: undefined;
	};
	/** The preview records as stored, for `previewRecordsWithReceipts` to read. */
	const readStoredPreviews = async (project: string) => {
		const prefix = `previews/${project}/`;
		const previews: unknown[] = [];
		for (const key of [...(await listKeys(clients, bucket, prefix))].sort()) {
			const object = await readObject(clients, bucket, key);
			if (object) previews.push(JSON.parse(object.body));
		}
		return previews;
	};
	const resourceKey = (
		project: string,
		record: Pick<ResourceRecord, "kind" | "name" | "owner">,
	) =>
		`resources/${project}/${instanceStage(record)}/${record.kind}.${record.name}.json`;
	/**
	 * The record's ETag (none when there is no record) if the record at `key`
	 * decodes to `expected`, absent when `expected` is; false when it is
	 * another. The write that follows is conditional on that ETag, so a
	 * change in between fails it.
	 */
	const unchangedResource = async (
		key: string,
		expected: ResourceRecord | undefined,
	): Promise<{ readonly etag?: string } | false> => {
		const object = await readObject(clients, bucket, key);
		const record = object
			? decodeResourceInstance(JSON.parse(object.body))
			: undefined;
		if (!sameRecord(record, expected)) return false;
		if (object && !object.etag)
			throw new Error(
				`S3 returned ${key} without an ETag; cannot write it conditionally.`,
			);
		return object?.etag ? { etag: object.etag } : {};
	};
	/**
	 * The ETag of the preview's stored record (none when nothing is stored)
	 * if what `getPreview` reads for `name` is `expected` (`samePreview`):
	 * the stored record, else one read from a receipt left without it; false when it is
	 * another. The write that follows is conditional on that ETag, or on
	 * there still being no record.
	 */
	const unchangedPreview = async (
		project: string,
		name: string,
		expected: PreviewRecord | undefined,
	): Promise<{ readonly etag?: string } | false> => {
		const key = `previews/${project}/${name}.json`;
		const object = await readObject(clients, bucket, key);
		let record: PreviewRecord | undefined;
		if (object) record = decodePreviewRecord(JSON.parse(object.body));
		else {
			const receipt = await readStoredReceipt(project, name);
			record = receipt ? previewRecordFromReceipt(receipt) : undefined;
		}
		if (!samePreview(record, expected)) return false;
		if (object && !object.etag)
			throw new Error(
				`S3 returned ${key} without an ETag; cannot write it conditionally.`,
			);
		return object?.etag ? { etag: object.etag } : {};
	};
	/** A conditional write: false when S3 refuses its condition. */
	const conditionally = async (send: () => Promise<unknown>) => {
		try {
			await send();
			return true;
		} catch (error) {
			if (isAwsError(error, "PreconditionFailed", "ConditionalRequestConflict"))
				return false;
			throw error;
		}
	};
	/**
	 * A conditional put of `body` at `key`: false when S3 refuses its
	 * condition, unless the SDK sent it more than once and what is stored
	 * now is exactly `body`. An earlier attempt then committed and its
	 * answer was lost, and the retry's condition failed against that very
	 * write. Callers that sealed something the record names reconcile any
	 * other outcome themselves (`publishGeneration`).
	 */
	const conditionalPut = async (
		key: string,
		body: string,
		condition: { readonly IfMatch: string } | { readonly IfNoneMatch: "*" },
	) => {
		try {
			await clients.s3.send(
				new PutObjectCommand({
					Bucket: bucket,
					Key: key,
					Body: body,
					ContentType: "application/json",
					...condition,
				}),
			);
			return true;
		} catch (error) {
			if (
				!isAwsError(error, "PreconditionFailed", "ConditionalRequestConflict")
			)
				throw error;
			const attempts = (error as { $metadata?: { attempts?: number } })
				.$metadata?.attempts;
			if ((attempts ?? 1) <= 1) return false;
			return (await readObject(clients, bucket, key))?.body === body;
		}
	};
	/** Store `preview` only while what is read for its name is still `expected`: a deploy's record, or one re-saved as read. */
	const writePreview = async (
		project: string,
		preview: PreviewRecord,
		expected: PreviewRecord | undefined,
	): Promise<boolean> => {
		const read = await unchangedPreview(project, preview.name, expected);
		if (!read) return false;
		return conditionalPut(
			`previews/${project}/${preview.name}.json`,
			`${JSON.stringify(preview, null, "\t")}\n`,
			read.etag ? { IfMatch: read.etag } : { IfNoneMatch: "*" },
		);
	};
	/** A stage's current receipt, as written. */
	const readStoredReceipt = async (project: string, stage: string) => {
		const object = await readObject(
			clients,
			bucket,
			`receipts/${project}/${stage}/latest.json`,
		);
		return object ? (JSON.parse(object.body) as DeploymentReceipt) : undefined;
	};
	/** Every stage's current receipt, as written. */
	const readStoredReceipts = async (project: string) => {
		const stages = await listPrefixes(clients, bucket, `receipts/${project}/`);
		const receipts: DeploymentReceipt[] = [];
		for (const stage of stages) {
			const receipt = await readStoredReceipt(project, stage);
			if (receipt) receipts.push(receipt);
		}
		return receipts;
	};
	const readResources = async (project: string) => {
		const prefix = `resources/${project}/`;
		const stored: unknown[] = [];
		for (const key of [...(await listKeys(clients, bucket, prefix))].sort()) {
			const object = await readObject(clients, bucket, key);
			if (object) stored.push(JSON.parse(object.body));
		}
		return stored.map(decodeResourceInstance);
	};
	return {
		name: "aws",
		aws: {
			account: options.account,
			region: options.region,
			bucket,
			kmsAlias,
			...(options.profile ? { profile: options.profile } : {}),
		},
		describe: () =>
			`AWS account ${options.account} (${options.region}), bucket ${bucket}`,
		secrets: {
			compareAndSet: async (project, stage, name, expected, value) => {
				let matched = false;
				await updateSecrets(
					clients,
					bucket,
					kmsAlias,
					secretsKey(project, stage),
					(current) => {
						matched = current[name] === expected;
						return matched ? { ...current, [name]: value } : current;
					},
				);
				return matched;
			},
			list: async (project, stage) => {
				const { secrets } = await readSecrets(
					clients,
					bucket,
					secretsKey(project, stage),
				);
				return Object.keys(secrets).sort();
			},
			get: async (project, stage, name) => {
				const { secrets } = await readSecrets(
					clients,
					bucket,
					secretsKey(project, stage),
				);
				return secrets[name];
			},
			set: (project, stage, name, value) =>
				updateSecrets(
					clients,
					bucket,
					kmsAlias,
					secretsKey(project, stage),
					(current) => ({ ...current, [name]: value }),
				),
			unset: (project, stage, name) =>
				updateSecrets(
					clients,
					bucket,
					kmsAlias,
					secretsKey(project, stage),
					(current) => {
						const { [name]: _removed, ...rest } = current;
						return rest;
					},
				),
		},
		records: {
			putConfigIfUnchanged: async (project, document, expected) => {
				const key = `config/${project}/current.json`;
				const current = await readObject(clients, bucket, key);
				if (
					JSON.stringify(current ? JSON.parse(current.body) : undefined) !==
					JSON.stringify(expected)
				)
					return false;
				const body = `${JSON.stringify(document, null, "\t")}\n`;
				try {
					await clients.s3.send(
						new PutObjectCommand({
							Bucket: bucket,
							Key: key,
							Body: body,
							ContentType: "application/json",
							...(current?.etag
								? { IfMatch: current.etag }
								: { IfNoneMatch: "*" }),
						}),
					);
				} catch (error) {
					if (
						isAwsError(
							error,
							"PreconditionFailed",
							"ConditionalRequestConflict",
						)
					)
						return false;
					throw error;
				}
				await clients.s3.send(
					new PutObjectCommand({
						Bucket: bucket,
						Key: `config/${project}/history/${document.updatedAt ?? Date.now()}.json`,
						Body: body,
						ContentType: "application/json",
					}),
				);
				return true;
			},
			// The current receipt only over the one expected, by its ETag; its history entry only
			// once it is current, so a superseded deploy adds none.
			putReceiptIfUnchanged: async (project, receipt, expected) => {
				const latest = `receipts/${project}/${receipt.stage}/latest.json`;
				const read = await readObject(clients, bucket, latest);
				const now = read
					? (JSON.parse(read.body) as DeploymentReceipt)
					: undefined;
				if (now && expected ? !sameReceipt(now, expected) : now !== expected)
					return false;
				const body = `${JSON.stringify(receipt, null, "\t")}\n`;
				if (
					!(await conditionally(() =>
						clients.s3.send(
							new PutObjectCommand({
								Bucket: bucket,
								Key: latest,
								Body: body,
								ContentType: "application/json",
								...(read?.etag ? { IfMatch: read.etag } : { IfNoneMatch: "*" }),
							}),
						),
					))
				)
					return false;
				await clients.s3.send(
					new PutObjectCommand({
						Bucket: bucket,
						Key: `receipts/${project}/${receipt.stage}/${receipt.deployedAt}.json`,
						Body: body,
						ContentType: "application/json",
					}),
				);
				return true;
			},
			getReceipt: async (project, stage) => {
				const stored = await readStoredReceipt(project, stage);
				return stored ? decodeReceipt(stored) : undefined;
			},
			deleteReceiptIfUnchanged: async (project, expected) => {
				const latest = `receipts/${project}/${expected.stage}/latest.json`;
				const read = await readObject(clients, bucket, latest);
				if (!read) return true;
				if (
					!sameReceipt(JSON.parse(read.body) as DeploymentReceipt, expected) ||
					!read.etag
				)
					return false;
				const etag = read.etag;
				return conditionally(() =>
					clients.s3.send(
						new DeleteObjectCommand({
							Bucket: bucket,
							Key: latest,
							IfMatch: etag,
						}),
					),
				);
			},
			listReceipts: async (project) =>
				(await readStoredReceipts(project)).map(decodeReceipt),
			// One object per attempt, beside the receipts: `footprints/<project>/<stage>/<attempt>.json`.
			putFootprint: async (project, footprint) => {
				await clients.s3.send(
					new PutObjectCommand({
						Bucket: bucket,
						Key: footprintKey(
							project,
							targetStage(footprint.target),
							footprint.attempt,
						),
						Body: `${JSON.stringify(footprint, null, "\t")}\n`,
						ContentType: "application/json",
					}),
				);
			},
			listFootprints: async (project) => {
				const footprints: DeploymentFootprint[] = [];
				for (const key of await listKeys(
					clients,
					bucket,
					`footprints/${project}/`,
				)) {
					const object = await readObject(clients, bucket, key);
					if (object)
						footprints.push(
							decodeFootprint(JSON.parse(object.body), `s3://${bucket}/${key}`),
						);
				}
				return footprints;
			},
			deleteFootprint: async (project, stage, attempt) => {
				await clients.s3.send(
					new DeleteObjectCommand({
						Bucket: bucket,
						Key: footprintKey(project, stage, attempt),
					}),
				);
			},
			putCatalog: async (project, fingerprint, catalog) => {
				await clients.s3.send(
					new PutObjectCommand({
						Bucket: bucket,
						Key: `catalogs/${project}/${fingerprint}.json`,
						Body: `${JSON.stringify(catalog, null, "\t")}\n`,
						ContentType: "application/json",
					}),
				);
			},
			getCatalog: async (project, fingerprint) => {
				const object = await readObject(
					clients,
					bucket,
					`catalogs/${project}/${fingerprint}.json`,
				);
				return object ? (JSON.parse(object.body) as unknown) : undefined;
			},
			putModel: async (project, fingerprint, model) => {
				await clients.s3.send(
					new PutObjectCommand({
						Bucket: bucket,
						Key: `models/${project}/${fingerprint}.json`,
						Body: `${JSON.stringify(model, null, "\t")}\n`,
						ContentType: "application/json",
					}),
				);
			},
			getModel: async (project, fingerprint) => {
				const object = await readObject(
					clients,
					bucket,
					`models/${project}/${fingerprint}.json`,
				);
				return object ? (JSON.parse(object.body) as unknown) : undefined;
			},
			putStoryboard: async (project, fingerprint, storyboard) => {
				await clients.s3.send(
					new PutObjectCommand({
						Bucket: bucket,
						Key: `storyboards/${project}/${fingerprint}.json`,
						Body: `${JSON.stringify(storyboard, null, "\t")}\n`,
						ContentType: "application/json",
					}),
				);
			},
			getStoryboard: async (project, fingerprint) => {
				const object = await readObject(
					clients,
					bucket,
					`storyboards/${project}/${fingerprint}.json`,
				);
				return object ? (JSON.parse(object.body) as unknown) : undefined;
			},
			// Whatever the project holds: receipts, resource instances, preview records, or configuration.
			listProjects: async () =>
				[
					...new Set(
						(
							await Promise.all(
								[
									"receipts/",
									"resources/",
									"previews/",
									"config/",
									"footprints/",
								].map((prefix) => listPrefixes(clients, bucket, prefix)),
							)
						).flat(),
					),
				].sort(),
			getConfig: async (project) => readConfig(project),
			listPreviews: async (project) =>
				previewRecordsWithReceipts(
					await readStoredPreviews(project),
					await readStoredReceipts(project),
				),
			getPreview: async (project, name) => {
				const object = await readObject(
					clients,
					bucket,
					`previews/${project}/${name}.json`,
				);
				if (object) return decodePreviewRecord(JSON.parse(object.body));
				const receipt = await readStoredReceipt(project, name);
				return receipt ? previewRecordFromReceipt(receipt) : undefined;
			},
			putPreviewIfUnchanged: async (project, preview, expected) =>
				writePreview(project, preview, expected),
			deletePreviewIfUnchanged: async (project, expected) => {
				const read = await unchangedPreview(project, expected.name, expected);
				if (!read) return false;
				// A preview read from an old receipt has no record to remove.
				if (!read.etag) return true;
				const etag = read.etag;
				return conditionally(() =>
					clients.s3.send(
						new DeleteObjectCommand({
							Bucket: bucket,
							Key: `previews/${project}/${expected.name}.json`,
							IfMatch: etag,
						}),
					),
				);
			},
			listResources: async (project) => readResources(project),
			getResource: async (project, stage, kind, name) => {
				const object = await readObject(
					clients,
					bucket,
					`resources/${project}/${stage}/${kind}.${name}.json`,
				);
				if (!object) return undefined;
				return decodeResourceInstance(JSON.parse(object.body));
			},
			putResourceIfUnchanged: async (project, instance, expected) => {
				const key = resourceKey(project, instance);
				const read = await unchangedResource(key, expected);
				if (!read) return false;
				return conditionalPut(
					key,
					`${JSON.stringify(decodeResourceInstance(instance), null, "\t")}\n`,
					read.etag ? { IfMatch: read.etag } : { IfNoneMatch: "*" },
				);
			},
			deleteResourceIfUnchanged: async (project, expected) => {
				const key = resourceKey(project, expected);
				const read = await unchangedResource(key, expected);
				// Only a record read can be what was expected, and S3 deletes it only while its ETag holds.
				if (!read || !read.etag) return false;
				const etag = read.etag;
				return conditionally(() =>
					clients.s3.send(
						new DeleteObjectCommand({
							Bucket: bucket,
							Key: key,
							IfMatch: etag,
						}),
					),
				);
			},
			listDeploys: async (project, stage) => {
				const prefix = `receipts/${project}/${stage}/`;
				const keys = (await listKeys(clients, bucket, prefix))
					.filter((key) => !key.endsWith("/latest.json"))
					.sort()
					.reverse();
				const receipts: DeploymentReceipt[] = [];
				for (const key of keys) {
					const object = await readObject(clients, bucket, key);
					if (object)
						receipts.push(JSON.parse(object.body) as DeploymentReceipt);
				}
				return receipts.map(decodeReceipt);
			},
		},
		forgetState: async (project, stage) => {
			for (const key of await listKeys(
				clients,
				bucket,
				`state/${project}/${stage}/`,
			))
				await clients.s3.send(
					new DeleteObjectCommand({ Bucket: bucket, Key: key }),
				);
		},
		state: async (project, stage) => ({
			backendUrl: `s3://${bucket}/state/${project}/${stage}?region=${options.region}`,
			secretsProvider: `awskms://${kmsAlias}?region=${options.region}`,
			env: {
				AWS_REGION: options.region,
				...profileEnv(options.profile),
			},
			readObject: async (key) => {
				try {
					const result = await clients.s3.send(
						new GetObjectCommand({
							Bucket: bucket,
							Key: `state/${project}/${stage}/${key}`,
						}),
					);
					return result.Body
						? await result.Body.transformToString()
						: undefined;
				} catch {
					return undefined;
				}
			},
		}),
		check: async () => {
			const checks: HostCheck[] = [];
			try {
				const identity = await clients.sts.send(
					new GetCallerIdentityCommand({}),
				);
				const ok = identity.Account === options.account;
				checks.push({
					name: "credentials",
					ok,
					detail: ok
						? `${identity.Arn}`
						: `signed in to account ${identity.Account}, host expects ${options.account}`,
				});
			} catch (error) {
				checks.push({
					name: "credentials",
					ok: false,
					detail: `no AWS credentials: ${(error as Error).message}`,
				});
				return checks;
			}
			try {
				await clients.s3.send(new HeadBucketCommand({ Bucket: bucket }));
				checks.push({ name: "state bucket", ok: true, detail: bucket });
			} catch (error) {
				checks.push({
					name: "state bucket",
					ok: false,
					detail: `${bucket}: ${(error as Error).message}`,
				});
			}
			try {
				await clients.kms.send(new DescribeKeyCommand({ KeyId: kmsAlias }));
				checks.push({ name: "kms key", ok: true, detail: kmsAlias });
			} catch (error) {
				checks.push({
					name: "kms key",
					ok: false,
					detail: `${kmsAlias}: ${(error as Error).message}`,
				});
			}
			return checks;
		},
	};
}

export type ConnectResult = {
	readonly account: string;
	readonly region: string;
	readonly bucket: string;
	readonly kmsAlias: string;
	readonly steps: readonly {
		readonly name: string;
		readonly created: boolean;
	}[];
};

/**
 * Create the host's resources in an account, idempotently: the state bucket
 * (versioned, public access blocked) and the KMS key behind alias/telos.
 * Rerunning against an existing host creates nothing.
 */
export async function connectAwsHost(options: {
	readonly region: string;
	readonly profile?: string;
	readonly bucket?: string;
	readonly kmsAlias?: string;
	readonly clients?: AwsClients;
}): Promise<ConnectResult> {
	const clients =
		options.clients ?? awsClients(options.region, options.profile);
	const identity = await clients.sts.send(new GetCallerIdentityCommand({}));
	const account = String(identity.Account);
	const bucket = options.bucket ?? defaultBucketName(account, options.region);
	const kmsAlias = options.kmsAlias ?? "alias/telos";
	const steps: { name: string; created: boolean }[] = [];

	let bucketExists = true;
	try {
		await clients.s3.send(new HeadBucketCommand({ Bucket: bucket }));
	} catch (error) {
		if (!isAwsError(error, "NotFound", "NoSuchBucket")) throw error;
		bucketExists = false;
	}
	if (!bucketExists) {
		await clients.s3.send(
			new CreateBucketCommand({
				Bucket: bucket,
				...(options.region === "us-east-1"
					? {}
					: {
							CreateBucketConfiguration: {
								LocationConstraint: options.region as BucketLocationConstraint,
							},
						}),
			}),
		);
		await clients.s3.send(
			new PutPublicAccessBlockCommand({
				Bucket: bucket,
				PublicAccessBlockConfiguration: {
					BlockPublicAcls: true,
					BlockPublicPolicy: true,
					IgnorePublicAcls: true,
					RestrictPublicBuckets: true,
				},
			}),
		);
		await clients.s3.send(
			new PutBucketVersioningCommand({
				Bucket: bucket,
				VersioningConfiguration: { Status: "Enabled" },
			}),
		);
	}
	steps.push({ name: `bucket ${bucket}`, created: !bucketExists });

	let keyExists = true;
	try {
		await clients.kms.send(new DescribeKeyCommand({ KeyId: kmsAlias }));
	} catch (error) {
		if (!isAwsError(error, "NotFoundException")) throw error;
		keyExists = false;
	}
	if (!keyExists) {
		const key = await clients.kms.send(
			new CreateKeyCommand({ Description: "telos: Pulumi secrets provider" }),
		);
		await clients.kms.send(
			new CreateAliasCommand({
				AliasName: kmsAlias,
				TargetKeyId: key.KeyMetadata.KeyId,
			}),
		);
	}
	steps.push({ name: `kms key ${kmsAlias}`, created: !keyExists });

	return { account, region: options.region, bucket, kmsAlias, steps };
}

/** The `awsHost({ ... })` expression for telos.config.ts, listing only the non-default fields. */
export function renderAwsHost(
	result: Pick<ConnectResult, "account" | "region" | "bucket" | "kmsAlias"> & {
		readonly profile?: string;
	},
): string {
	const fields = [
		`account: ${JSON.stringify(result.account)}`,
		`region: ${JSON.stringify(result.region)}`,
		...(result.bucket !== defaultBucketName(result.account, result.region)
			? [`bucket: ${JSON.stringify(result.bucket)}`]
			: []),
		...(result.kmsAlias !== "alias/telos"
			? [`kmsAlias: ${JSON.stringify(result.kmsAlias)}`]
			: []),
		...(result.profile ? [`profile: ${JSON.stringify(result.profile)}`] : []),
	];
	return `awsHost({ ${fields.join(", ")} })`;
}
