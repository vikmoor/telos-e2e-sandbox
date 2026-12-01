import type { Renditions } from "../media/index.ts";

export type FileContentType =
	| "image/jpeg"
	| "image/png"
	| "image/webp"
	| "image/gif"
	| "application/pdf";
export type FileScope = "application" | "tenant";
export type FileRenditions = Readonly<Record<string, Renditions>>;

export type FileCollectionOptions<
	Scope extends FileScope,
	Groups extends FileRenditions,
> = {
	readonly scope: Scope;
	readonly accept: Readonly<
		Partial<Record<FileContentType, { readonly maxBytes: number }>>
	>;
	readonly renditions?: Groups;
	readonly legacy?: { readonly bucket: string; readonly region?: string };
	/** Inspect or replace the verified bytes. Throw to reject the upload. May run again after an interrupted attempt. */
	readonly process?: (file: {
		readonly id: string;
		readonly orgId: string | null;
		readonly filename: string;
		readonly contentType: FileContentType;
		readonly bytes: Uint8Array;
	}) => Promise<Uint8Array | undefined> | Uint8Array | undefined;
};

export type FileCollectionRoute = {
	readonly origin: "files";
	readonly pattern: string;
	readonly collection: string;
	readonly scope: FileScope;
	readonly renditions: FileRenditions;
};

export type GroupName<Groups extends FileRenditions> = Extract<
	keyof Groups,
	string
>;
export type Preset<
	Groups extends FileRenditions,
	Group extends keyof Groups,
> = Extract<keyof Groups[Group]["presets"], string>;
export type FileUrlOptions = {
	readonly route?: string;
	readonly apiPrefix?: string;
};
export type FileUrls<Groups extends FileRenditions> = {
	publicUrl(fileId: string, options?: FileUrlOptions): string;
	renditionUrl<Group extends GroupName<Groups>>(
		fileId: string,
		group: Group,
		preset: Preset<Groups, Group>,
		options?: FileUrlOptions,
	): string;
};

export type FileCollection<
	Scope extends FileScope = FileScope,
	Groups extends FileRenditions = FileRenditions,
> = {
	readonly kind: "fileCollection";
	readonly name: string;
	readonly options: FileCollectionOptions<Scope, Groups>;
	/** Bind using an organization ID obtained by trusted application code. */
	use(
		...scope: Scope extends "tenant" ? [tenant: { readonly orgId: string }] : []
	): Promise<CollectionHandle<Scope, Groups>>;
	delivery(pattern: string): FileCollectionRoute;
} & FileUrls<Groups>;

export type DeclaredFileCollection = Pick<
	FileCollection,
	"kind" | "name" | "options" | "delivery"
>;

export type BrowserUpload =
	| {
			readonly method: "POST";
			readonly url: string;
			readonly fields: Readonly<Record<string, string>>;
	  }
	| {
			readonly method: "PUT";
			readonly url: string;
			readonly headers: Readonly<Record<string, string>>;
	  };

export type PublicationGrant =
	| { readonly kind: "application" }
	| { readonly kind: "tenant" }
	| { readonly kind: "sites"; readonly siteIds: readonly string[] };

type Details = { readonly id: string; readonly filename: string };
export type FileRecord = Details &
	(
		| { readonly status: "processing" }
		| {
				readonly status: "rejected";
				readonly reason: "expired" | "size" | "type" | "processor";
		  }
		| {
				readonly status: "ready";
				readonly size: number;
				readonly contentType: FileContentType;
				readonly publication: PublicationGrant | null;
		  }
		| { readonly status: "deleted" }
	);

type PreviewOptions = {
	readonly expiresIn?: number;
	readonly apiPrefix?: string;
} & (
	| { readonly rendition?: never }
	| { readonly rendition: { readonly group: string; readonly preset: string } }
);

export type CollectionHandle<
	Scope extends FileScope,
	Groups extends FileRenditions,
> = {
	beginUpload(input: {
		readonly filename: string;
		readonly contentType: FileContentType;
		readonly expiresIn?: number;
		readonly apiPrefix?: string;
	}): Promise<{
		readonly uploadId: string;
		readonly expiresAt: string;
		readonly uploadRequest: BrowserUpload;
	}>;
	/**
	 * Returns the observed record. Retry a processing record to retrieve the
	 * outcome or reclaim an expired attempt. A terminal write started within
	 * its lease may finish after expiry if its record version still matches.
	 */
	completeUpload(uploadId: string): Promise<FileRecord | undefined>;
	get(fileId: string): Promise<FileRecord | undefined>;
	temporaryUrl(
		fileId: string,
		options?: PreviewOptions,
	): Promise<{ readonly url: string; readonly expiresAt: string } | undefined>;
	publish(
		fileId: string,
		...grant: Scope extends "tenant"
			? [grant: Extract<PublicationGrant, { kind: "tenant" | "sites" }>]
			: []
	): Promise<FileRecord | undefined>;
	unpublish(fileId: string): Promise<FileRecord | undefined>;
	delete(fileId: string): Promise<FileRecord | undefined>;
	adopt(options: {
		readonly binaryId: string;
		readonly filename: string;
		readonly contentType: FileContentType;
	}): Promise<FileRecord>;
	cleanup(): Promise<number>;
} & FileUrls<Groups>;
