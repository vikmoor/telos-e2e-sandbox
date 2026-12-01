/** One recorded call to a method on a `recordingPort<T>()`. */
export type PortCall<T extends object, K extends keyof T = keyof T> = {
	readonly method: K;
	readonly args: T[K] extends (...args: infer A) => unknown ? A : never;
};

/**
 * A generic, zero-boilerplate recording test double for any Telos port interface.
 * Pass `recorder.port` into `useTestApp({ overrides: [provide(myPort, recorder.port)] })`
 * to assert outgoing port calls without writing a custom fake adapter class first.
 */
export type RecordingPort<T extends object> = {
	/** The proxy instance implementing `T` to pass into `createTestApp` / `useTestApp`. */
	readonly port: T;
	/** Every recorded invocation across all methods, in call order. */
	readonly calls: readonly PortCall<T>[];
	/** Recorded argument tuples for one specific method of `T`. */
	callsTo<K extends keyof T>(
		method: K,
	): readonly (T[K] extends (...args: infer A) => unknown ? A : never)[];
	/** Clear all recorded calls. */
	clear(): void;
};

/**
 * Create a recording test double for port interface `T`.
 * Methods present in `stubs` record their arguments and delegate to the stub;
 * all other methods record their arguments and resolve to `undefined`.
 */
export function recordingPort<T extends object>(
	stubs: Partial<T> = {},
): RecordingPort<T> {
	const recorded: PortCall<T>[] = [];
	const proxy = new Proxy({} as T, {
		get(_target, property) {
			if (property === "then" || typeof property === "symbol") return undefined;
			const key = property as keyof T;
			const stub = stubs[key];
			if (stub !== undefined && typeof stub !== "function") return stub;
			return (...args: unknown[]) => {
				recorded.push({
					method: key,
					args: args as PortCall<T>["args"],
				});
				if (typeof stub === "function") {
					return (stub as (...input: unknown[]) => unknown)(...args);
				}
				return Promise.resolve(undefined);
			};
		},
	});
	return {
		port: proxy,
		get calls() {
			return [...recorded];
		},
		callsTo<K extends keyof T>(method: K) {
			return recorded
				.filter((entry) => entry.method === method)
				.map(
					(entry) =>
						entry.args as T[K] extends (...args: infer A) => unknown
							? A
							: never,
				);
		},
		clear() {
			recorded.length = 0;
		},
	};
}
