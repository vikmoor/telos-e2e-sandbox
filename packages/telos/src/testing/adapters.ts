import { flushCoverage } from "../internal/runtime/coverage.ts";
import { bindResource } from "../internal/runtime/index.ts";
import { constructPort, type Port, type PortMode } from "../port/index.ts";
import { secretResourceKey } from "../secret/index.ts";

/**
 * Construct one of a port's adapters through its declared factory, for
 * adapter tests. Going through the factory is what lets the gaps report see
 * that the adapter was exercised.
 */
export async function constructAdapter<T extends object>(
	port: Port<T>,
	mode: PortMode,
	options: { readonly secrets?: Readonly<Record<string, string>> } = {},
): Promise<T> {
	for (const [name, value] of Object.entries(options.secrets ?? {})) {
		bindResource(secretResourceKey(name), value);
	}
	const adapter = await constructPort(port, mode);
	flushCoverage();
	return adapter;
}
