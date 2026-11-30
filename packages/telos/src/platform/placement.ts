/**
 * What something runs on, as data, and when two settings are the same.
 * Kept free of everything else in the platform so the browser can use it.
 */

/**
 * One provider named by its package suffix with its options, as data:
 * `{ aws: { region: "us-east-2" } }` means `aws({ region: "us-east-2" })`
 * from `@telos/provider-aws`. Exactly one key: read it through
 * `placementOf` (or `readPlacement`), never by its first key.
 */
export type ProviderSpec = Readonly<
	Record<string, Readonly<Record<string, unknown>>>
>;

/**
 * "Runs on", parsed: the provider a spec names, the connection and region
 * its options give (when they give them as strings), and all of its options.
 */
export type Placement = {
	readonly provider: string;
	/** The connection the options name, as written: `neon`, `neon:work`, `production`. */
	readonly connection?: string;
	readonly region?: string;
	readonly options: Readonly<Record<string, unknown>>;
};

/** A value with object keys sorted at every depth; array order is kept. */
function canonicalValue(value: unknown): unknown {
	return Array.isArray(value)
		? value.map(canonicalValue)
		: value && typeof value === "object"
			? Object.fromEntries(
					Object.entries(value)
						.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
						.map(([key, entry]) => [key, canonicalValue(entry)]),
				)
			: value;
}

/**
 * JSON with object keys sorted at every depth, array order kept: two
 * settings are equal when this says so. The one definition of "equal
 * settings"; the deployment-settings revision and provider identity both
 * use it.
 */
export function canonicalJson(value: unknown): string {
	return JSON.stringify(canonicalValue(value));
}

/** The identity of a provider spec: equal for the same provider and options, whatever order the options were written in. */
export function providerSpecKey(spec: ProviderSpec): string {
	return canonicalJson(spec);
}

/** Whether two specs name the same provider with the same options. */
export function sameProviderSpec(
	left: ProviderSpec,
	right: ProviderSpec,
): boolean {
	return providerSpecKey(left) === providerSpecKey(right);
}

/**
 * The placement a spec says, or undefined when it is not one: it must name
 * exactly one provider, with an object of options. For stored data that
 * may be malformed; `placementOf` throws instead.
 */
export function readPlacement(spec: unknown): Placement | undefined {
	if (!spec || typeof spec !== "object" || Array.isArray(spec))
		return undefined;
	const entries = Object.entries(spec);
	const only = entries[0];
	if (entries.length !== 1 || !only) return undefined;
	const [provider, options] = only;
	if (!options || typeof options !== "object" || Array.isArray(options))
		return undefined;
	const fields = options as Readonly<Record<string, unknown>>;
	return {
		provider,
		...(typeof fields.connection === "string"
			? { connection: fields.connection }
			: {}),
		...(typeof fields.region === "string" ? { region: fields.region } : {}),
		options: fields,
	};
}

/** The placement a spec says. Throws on anything but exactly one provider with an object of options; `where` names the spec in the message. */
export function placementOf(
	spec: ProviderSpec,
	where = "A provider spec",
): Placement {
	const placement = readPlacement(spec);
	if (placement) return placement;
	const entries = spec && typeof spec === "object" ? Object.entries(spec) : [];
	if (entries.length !== 1)
		throw new Error(
			`${where} must name exactly one provider, such as { aws: { region: "us-east-2" } }.`,
		);
	throw new Error(
		`${where}: options for ${entries[0]?.[0]} must be an object.`,
	);
}

/** Whether a spec names `provider`. False for a malformed spec. */
export function placedOn(spec: unknown, provider: string): boolean {
	return readPlacement(spec)?.provider === provider;
}
