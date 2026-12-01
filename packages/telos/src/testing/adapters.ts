import { flushCoverage } from "../internal/runtime/coverage.ts";
import { bindResource } from "../internal/runtime/index.ts";
import { constructPort, type Port, type PortMode } from "../port/index.ts";
import { secretResourceKey } from "../secret/index.ts";
import type { SecretOverride } from "./overrides.ts";

/**
 * Construct one of a port's adapters through its declared factory, for
 * adapter tests. Going through the factory is what lets the gaps report see
 * that the adapter was exercised.
 */
export async function constructAdapter<T extends object>(
	port: Port<T>,
	mode: PortMode,
	options: { readonly overrides?: readonly SecretOverride[] } = {},
): Promise<T> {
	for (const { name, value } of options.overrides ?? []) {
		bindResource(secretResourceKey(name), value);
	}
	const adapter = await constructPort(port, mode);
	flushCoverage();
	return adapter;
}
