import { resolveResource } from "./index.ts";

/**
 * A handle that forwards every property access to the resource bound under
 * `key`, except for the declaration metadata in `meta`, which is always
 * available. Methods are bound to the resolved instance.
 */
export function createLazyHandle<T extends object, Meta extends object>(
	key: string,
	meta: Meta,
	resolve: (key: string) => object = resolveResource,
	beforeCall?: (property: PropertyKey) => void,
	wrapCall?: (
		property: PropertyKey,
		args: unknown[],
		invoke: () => unknown,
	) => unknown,
): T & Meta {
	const metaKeys = new Set<PropertyKey>(Reflect.ownKeys(meta));
	return new Proxy({} as T & Meta, {
		get(_target, property) {
			if (metaKeys.has(property)) return Reflect.get(meta, property);
			const bound = resolve(key);
			const value = Reflect.get(bound, property, bound);
			return typeof value === "function"
				? (...args: unknown[]) => {
						beforeCall?.(property);
						const invoke = () => Reflect.apply(value, bound, args);
						return wrapCall ? wrapCall(property, args, invoke) : invoke();
					}
				: value;
		},
		has(_target, property) {
			return (
				metaKeys.has(property) ||
				Reflect.has(resolveResource<object>(key), property)
			);
		},
	});
}
