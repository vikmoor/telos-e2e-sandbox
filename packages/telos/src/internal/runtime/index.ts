import pino from "pino";
import {
	attachClientContract,
	type ClientContract,
	type FailureOf,
	type InputOf,
	type OutputOf,
} from "../../api/client.ts";
import type { AnyApiEndpoint, ApiContract } from "../../api/index.ts";
import type { EnqueueOptions, JobReceipt } from "../../jobs/index.ts";
import { recordCoverage } from "./coverage.ts";
import { enqueue, execute } from "./invoke.ts";

export const logger = pino({
	level: process.env.TELOS_LOG_LEVEL ?? "info",
	...(process.env.NODE_ENV === "test" ? { enabled: false } : {}),
});

/**
 * Process-wide binding registry. The host binds compiler-owned resources by
 * global name before application modules load; declarations resolve lazily.
 */
const bindings = new Map<string, unknown>();

export function bindResource(key: string, value: unknown): void {
	bindings.set(key, value);
}

export function resolveResource<T>(key: string): T {
	if (!bindings.has(key)) {
		throw new Error(
			`Resource "${key}" is not bound. Run through \`telos dev\`, \`telos test\`, or the app host.`,
		);
	}
	return bindings.get(key) as T;
}

export function resetResources(): void {
	bindings.clear();
}

/**
 * Endpoint loaders are registered by the generated `~telos/server` module so
 * endpoints load lazily and only when first invoked.
 */
/** Set on an endpoint function once its loader resolves, so failures can be attributed. */
export const ENDPOINT_ADDRESS: unique symbol = Symbol.for(
	"telos.endpoint.address",
);

type EndpointHandler = AnyApiEndpoint;
type EndpointLoader = () => Promise<EndpointHandler>;

const contracts = new Map<string, ApiContract>();
export function endpointContracts(): readonly ApiContract[] {
	return [...contracts.values()];
}
export function endpointContract(address: string): ApiContract {
	const contract = contracts.get(address);
	if (!contract) throw new Error(`Unknown operation "${address}".`);
	return contract;
}

const loaders = new Map<string, EndpointLoader>();
const loaded = new Map<string, Promise<EndpointHandler>>();

/**
 * How a runtime reaches the other runtimes of a split application: the
 * provider supplies it. The request and the result are the trusted control
 * path's, so a call between runtimes never crosses a public route.
 */
export type RemoteTransport = (
	runtime: string,
	request: {
		readonly action: "invoke";
		readonly traceparent?: string | undefined;
		readonly operation: string;
		readonly input?: unknown;
	},
) => Promise<unknown>;

const remotes = new Map<string, string>();
let transport: RemoteTransport | undefined;

/** Declare an endpoint that lives in another runtime: its contract is known here, its code is not. */
export function registerRemoteEndpoint(
	address: string,
	runtime: string,
	contract: ApiContract,
): void {
	remotes.set(address, runtime);
	contracts.set(address, contract);
	loaders.delete(address);
	loaded.delete(address);
}

/** The runtime an endpoint lives in when it is not this one. */
export function remoteRuntimeOf(address: string): string | undefined {
	return remotes.get(address);
}

/** The operations this runtime runs itself. */
export function localOperations(): readonly string[] {
	return [...loaders.keys()];
}

export function setRemoteTransport(next: RemoteTransport | undefined): void {
	transport = next;
}

export function remoteTransport(): RemoteTransport | undefined {
	return transport;
}

export function registerEndpointLoader(
	address: string,
	loader: EndpointLoader,
	contract?: ApiContract,
): void {
	loaders.set(address, loader);
	if (contract) contracts.set(address, contract);
	loaded.delete(address);
}

export function loadEndpoint(address: string): Promise<EndpointHandler> {
	const cached = loaded.get(address);
	if (cached) return cached;
	const loader = loaders.get(address);
	if (!loader) {
		return Promise.reject(
			new Error(
				`Endpoint "${address}" is not registered. Run \`telos gen\` and import the generated server module.`,
			),
		);
	}
	const pending = loader().then((endpoint) => {
		Object.defineProperty(endpoint, ENDPOINT_ADDRESS, {
			value: address,
			configurable: true,
		});
		return endpoint;
	});
	loaded.set(address, pending);
	return pending;
}

/** Forget loaded endpoint modules so the next call re-imports them. Loaders stay registered. */
export function resetLoadedEndpoints(): void {
	loaded.clear();
}

export function resetEndpoints(): void {
	loaders.clear();
	contracts.clear();
	loaded.clear();
	remotes.clear();
}

/** The call signature of an endpoint, without its declaration metadata. */
export type ModuleClient<
	T,
	Background extends boolean | "required" = false,
> = T extends (...args: infer A) => infer R
	? ClientContract<InputOf<T>, OutputOf<T>, FailureOf<T>> &
			(Background extends "required" ? unknown : (...args: A) => R) &
			(Background extends true | "required"
				? {
						enqueue: (
							...args: [...A, options?: EnqueueOptions]
						) => Promise<JobReceipt>;
					}
				: unknown)
	: never;

/**
 * Create a typed client for one endpoint. Within a runtime this is a direct
 * in-process call; an endpoint in another runtime of a split application
 * is reached through the remote transport, with the same result and errors.
 */
export function createModuleClient<
	T,
	Background extends boolean | "required" = false,
>(contract: ApiContract): ModuleClient<T, Background> {
	const client = async (input?: unknown) => {
		recordCoverage("endpoint.client", contract.address);
		return execute(contract, input);
	};
	attachClientContract(client, Object.keys(contract.errors ?? {}));
	if (contract.background)
		Object.assign(client, {
			enqueue: (input?: unknown, options?: EnqueueOptions) =>
				enqueue(
					contract,
					contract.request ? input : undefined,
					contract.request ? options : (input as EnqueueOptions | undefined),
				),
		});
	return client as ModuleClient<T, Background>;
}
