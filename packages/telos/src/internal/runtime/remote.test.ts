import { afterEach, expect, it } from "vitest";
import { BusinessError } from "../../api/error.ts";
import { type ApiContract, ApiError, api, fail, ok } from "../../api/index.ts";
import { control } from "./control.ts";
import {
	createModuleClient,
	localOperations,
	registerEndpointLoader,
	registerRemoteEndpoint,
	resetEndpoints,
	setRemoteTransport,
} from "./index.ts";

const get = api(
	{ mode: "query", errors: { missing: 404 } },
	async (input: { id: string }) =>
		input.id === "none"
			? fail("missing", "No such item")
			: ok({ id: input.id }),
);
const contract: ApiContract = {
	address: "items.get",
	module: "items",
	name: "get",
	mode: "query",
	expose: true,
	method: "GET",
	path: "/items/:id",
	fingerprint: "v1",
	errors: { missing: { status: 404 } },
	request: {
		kind: "object",
		properties: { id: { schema: { kind: "string" }, optional: false } },
	},
};

afterEach(() => {
	resetEndpoints();
	setRemoteTransport(undefined);
});

/** The other runtime: it holds the endpoint's code and answers on its control path. */
async function otherRuntime(request: Parameters<typeof control>[0]) {
	resetEndpoints();
	registerEndpointLoader(contract.address, async () => get, contract);
	try {
		return await control(request);
	} finally {
		resetEndpoints();
		registerRemoteEndpoint(contract.address, "items", contract);
	}
}

it("runs an endpoint in another runtime through the transport, with the same result and errors as a local call", async () => {
	registerRemoteEndpoint(contract.address, "items", contract);
	const calls: unknown[] = [];
	setRemoteTransport(async (runtime, request) => {
		calls.push([runtime, request]);
		return otherRuntime(request);
	});
	const client = createModuleClient<typeof get>(contract);
	expect(await client({ id: "a" })).toEqual({ id: "a" });
	expect(calls).toEqual([
		["items", { action: "invoke", operation: "items.get", input: { id: "a" } }],
	]);
	// A declared failure comes back as the business error a local call throws.
	const error = await client({ id: "none" }).catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(BusinessError);
	expect(error).toMatchObject({
		code: "missing",
		status: 404,
		message: "No such item",
	});
	// Input is checked before anything crosses the boundary.
	const before = calls.length;
	await expect(client({} as { id: string })).rejects.toMatchObject({
		code: "bad_request",
	});
	expect(calls).toHaveLength(before);
	// Only what this runtime runs itself counts as its own.
	expect(localOperations()).toEqual([]);
});

it("reports an undeclared remote failure as an ApiError, and a runtime it cannot reach plainly", async () => {
	registerRemoteEndpoint(contract.address, "items", contract);
	const client = createModuleClient<typeof get>(contract);
	await expect(client({ id: "a" })).rejects.toThrow(
		'items.get runs in runtime "items", which this process cannot reach.',
	);
	setRemoteTransport(async () => ({
		ok: false,
		kind: "failed",
		error: { code: "internal", message: "boom" },
	}));
	const error = await client({ id: "a" }).catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(ApiError);
	expect(error).not.toBeInstanceOf(BusinessError);
	expect(error).toMatchObject({ code: "internal", status: 500 });
});
