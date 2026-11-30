import { ApiError, isUnimplemented, type Unimplemented } from "../api/index.ts";
import {
	declareCoverage,
	recordCoverage,
} from "../internal/runtime/coverage.ts";
import { createLazyHandle } from "../internal/runtime/handle.ts";
import { traceStoryboardStep } from "../internal/runtime/storyboard.ts";

/** Which adapter of a port the host should construct. */
export type PortMode = "default" | "local" | "test";

export type PortFactory<T> = () => T | Promise<T>;

export type PortAdapters<T> = {
	/** Used unless a more specific mode applies. Deployed stages always use this. */
	readonly default: PortFactory<T>;
	/** Used by `telos dev`. Falls back to `default`. */
	readonly local?: PortFactory<T>;
	/** Used by `telos test` unless a test substitutes an instance. Falls back to `default`. */
	readonly test?: PortFactory<T>;
};

export const PORT_META: unique symbol = Symbol.for("telos.port");

export type PortMeta<T> = {
	readonly name: string;
	readonly adapters: PortAdapters<T>;
};

export type Port<T extends object, Name extends string = string> = T & {
	readonly kind: "port";
	readonly name: Name;
	readonly [PORT_META]: PortMeta<T>;
};

export function portResourceKey(name: string): string {
	return `port:${name}`;
}

/**
 * Declare a port: a named slot for one implementation of an interface,
 * chosen by the environment the app runs in. Export it and register it in a
 * module's `ports` array. The host constructs one adapter per process, and tests can
 * substitute an instance through `createTestApp({ ports })`.
 *
 * Application code imports the handle and calls it directly, the same way it
 * uses a `database()` handle. Keep heavy adapters behind a dynamic import
 * inside their factory so other modes never load them.
 */
export function port<T extends object, const Name extends string = string>(
	name: Name,
	adapters: PortAdapters<T> | Unimplemented,
): Port<T, Name> {
	if (!/^[A-Z][A-Za-z0-9]*$/u.test(name)) {
		throw new Error(
			`Port name "${name}" must be PascalCase (e.g. "Payments").`,
		);
	}
	const resolvedAdapters: PortAdapters<T> = isUnimplemented(adapters)
		? { default: adapters }
		: adapters;
	if (typeof resolvedAdapters.default !== "function") {
		throw new Error(`Port "${name}" must declare a default adapter factory.`);
	}
	for (const mode of ["default", "local", "test"] as const) {
		const factory = resolvedAdapters[mode];
		if (factory && !isUnimplemented(factory))
			declareCoverage("adapter", `${name}.${mode}`);
	}
	return createLazyHandle<
		T,
		{ kind: "port"; name: Name; [PORT_META]: PortMeta<T> }
	>(
		portResourceKey(name),
		{
			kind: "port",
			name,
			[PORT_META]: { name, adapters: resolvedAdapters },
		},
		undefined,
		undefined,
		(property, args, invoke) =>
			traceStoryboardStep(
				{
					kind: "port",
					target: name,
					method: String(property),
					...(args.length > 0
						? { input: args.length === 1 ? args[0] : args }
						: {}),
				},
				invoke,
			),
	);
}

/** Construct the adapter for `mode`, falling back to `default`. */
export async function constructPort<T extends object>(
	handle: Port<T>,
	mode: PortMode,
): Promise<T> {
	const { adapters, name } = handle[PORT_META];
	const resolved: PortMode = adapters[mode] ? mode : "default";
	const factory = adapters[resolved] ?? adapters.default;
	if (isUnimplemented(factory)) {
		if (mode === "test") {
			return new Proxy({} as T, {
				get(_target, property) {
					if (property === "then") return undefined;
					return async () => {
						throw new ApiError(
							"unimplemented",
							`Port "${name}.${String(property)}" is not implemented yet. Pass a test double (e.g. recordingPort()) via useTestApp({ ports: { ${name}: ... } }).`,
							{ status: 501 },
						);
					};
				},
			});
		}
		return await factory();
	}
	recordCoverage("adapter", `${name}.${resolved}`);
	return await factory();
}
