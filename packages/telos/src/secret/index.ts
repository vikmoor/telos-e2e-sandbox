import {
	declareCoverage,
	recordCoverage,
} from "../internal/runtime/coverage.ts";
import { resolveResource } from "../internal/runtime/index.ts";

export type Secret<Name extends string = string> = (() => string) & {
	readonly kind: "secret";
	readonly name: Name;
};

export function secretResourceKey(name: string): string {
	return `secret:${name}`;
}

/** The value a secret resolves to under `telos test` unless a test overrides it. */
export function testPlaceholder(name: string): string {
	return `telos_test_${name.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase()}`;
}

/**
 * Declare a secret by name. Export it, register it in a module's `secrets` array, and call it
 * where the value is needed, never at module scope. Values are never in
 * code: `telos secret set <Name>` stores one locally, tests see a
 * placeholder or an override, and deployed stages receive provider bindings.
 */
export function secret<const Name extends string>(name: Name): Secret<Name> {
	if (!/^[A-Z][A-Za-z0-9]*$/u.test(name)) {
		throw new Error(
			`Secret name "${name}" must be PascalCase (e.g. "WebhookUrl").`,
		);
	}
	declareCoverage("secret", name);
	const read = (() => {
		recordCoverage("secret", name);
		return resolveResource<string>(secretResourceKey(name));
	}) as Secret<Name>;
	Object.defineProperty(read, "kind", { value: "secret", enumerable: false });
	Object.defineProperty(read, "name", {
		value: name,
		enumerable: false,
		configurable: true,
	});
	return read;
}
