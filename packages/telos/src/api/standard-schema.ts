/**
 * The Standard Schema interface (https://standardschema.dev), copied here so
 * telos has no runtime dependency on any validation library. Zod, Valibot,
 * ArkType, and others implement it.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
	readonly "~standard": {
		readonly version: 1;
		readonly vendor: string;
		readonly validate: (
			value: unknown,
		) => StandardResult<Output> | Promise<StandardResult<Output>>;
		readonly types?:
			| { readonly input: Input; readonly output: Output }
			| undefined;
	};
}

export type StandardResult<Output> =
	| { readonly value: Output; readonly issues?: undefined }
	| { readonly issues: ReadonlyArray<StandardIssue> };

export interface StandardIssue {
	readonly message: string;
	readonly path?:
		| ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
		| undefined;
}

export type InferInput<S> = S extends StandardSchemaV1<infer I, unknown>
	? I
	: never;
export type InferOutput<S> = S extends StandardSchemaV1<unknown, infer O>
	? O
	: never;

/** Render a Standard Schema issue path the same way wire validation does: `$.a.b[0]`. */
export function issuePath(path: StandardIssue["path"]): string {
	let out = "$";
	for (const segment of path ?? []) {
		const key = typeof segment === "object" ? segment.key : segment;
		out += typeof key === "number" ? `[${key}]` : `.${String(key)}`;
	}
	return out;
}
