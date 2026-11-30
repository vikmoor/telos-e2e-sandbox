import type { ServeContext } from "telos/platform";
import { expect, it, vi } from "vitest";

const { send, configurations } = vi.hoisted(() => ({
	send: vi.fn(),
	configurations: [] as Record<string, unknown>[],
}));
vi.mock("@aws-sdk/client-lambda", () => ({
	LambdaClient: class {
		constructor(options: Record<string, unknown>) {
			configurations.push(options);
		}
		send = send;
		destroy() {}
	},
	InvokeCommand: class {
		constructor(readonly input: Record<string, unknown>) {}
	},
}));

import { aws } from "./index.ts";

it("uses authenticated Lambda invocation without automatic command replay", async () => {
	const provider = aws({ region: "us-east-1" });
	const context = {
		plan: { runtimes: [{ name: "application" }] },
		receipt: { details: { "aws.function.application": "shop-runtime" } },
	} as unknown as ServeContext;
	send.mockResolvedValue({
		Payload: new TextEncoder().encode(JSON.stringify({ ok: true, value: 42 })),
	});
	const request = {
		action: "invoke" as const,
		operation: "shop.restock",
		input: { quantity: 2 },
	};
	expect(await provider.control?.(context, request)).toEqual({
		ok: true,
		value: 42,
	});
	expect(configurations.at(-1)).toMatchObject({
		region: "us-east-1",
		maxAttempts: 1,
	});
	const command = send.mock.calls.at(-1)?.[0];
	expect(command.input.FunctionName).toBe("shop-runtime");
	expect(JSON.parse(new TextDecoder().decode(command.input.Payload))).toEqual({
		source: "telos.control",
		request,
	});
	send.mockResolvedValue({ FunctionError: "Unhandled" });
	await expect(provider.control?.(context, request)).rejects.toThrow(
		"Runtime invocation failed",
	);
});
