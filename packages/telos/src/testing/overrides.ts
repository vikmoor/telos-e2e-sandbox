import type { Port } from "../port/index.ts";
import type { Secret } from "../secret/index.ts";

const kind: unique symbol = Symbol.for("telos.test.override");

type PortOverride = {
	readonly [kind]: "port";
	readonly name: string;
	readonly value: object;
};

export type SecretOverride = {
	readonly [kind]: "secret";
	readonly name: string;
	readonly value: string;
};

export type TestOverride = PortOverride | SecretOverride;

/** Supply an adapter or secret value for a declared resource in a test. */
export function provide<T extends object>(
	handle: Port<T>,
	value: NoInfer<T>,
): PortOverride;
export function provide(handle: Secret, value: string): SecretOverride;
export function provide(
	handle: Port<object> | Secret,
	value: object | string,
): TestOverride {
	if (handle.kind === "secret") {
		if (typeof value !== "string")
			throw new TypeError(
				`Secret "${handle.name}" requires a string override.`,
			);
		return { [kind]: "secret", name: handle.name, value };
	}
	if (!value || (typeof value !== "object" && typeof value !== "function"))
		throw new TypeError(`Port "${handle.name}" requires an adapter override.`);
	return { [kind]: "port", name: handle.name, value };
}

export function testBindings(overrides: readonly TestOverride[] = []) {
	const ports: Record<string, object> = Object.create(null);
	const secrets: Record<string, string> = Object.create(null);
	for (const override of overrides) {
		if (override[kind] === "port") ports[override.name] = override.value;
		else secrets[override.name] = override.value;
	}
	return { ports, secrets };
}
