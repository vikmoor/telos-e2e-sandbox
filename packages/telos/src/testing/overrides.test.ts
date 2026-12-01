import { expect, it } from "vitest";
import { port } from "../port/index.ts";
import { secret } from "../secret/index.ts";
import { provide, testBindings } from "./overrides.ts";

it("binds port adapters and secret values in separate namespaces without constructing the port", () => {
	const notifier = port<{ send(message: string): Promise<void> }>("Notifier", {
		default: () => {
			throw new Error("unexpected construction");
		},
	});
	const token = secret("Notifier");
	const adapter = { async send(_message: string) {} };
	const bindings = testBindings([
		provide(notifier, adapter),
		provide(token, "test-token"),
	]);
	expect(bindings.ports.Notifier).toBe(adapter);
	expect(bindings.secrets.Notifier).toBe("test-token");

	// @ts-expect-error The adapter must implement the declared port interface.
	provide(notifier, { send: async (_message: number) => {} });
	// @ts-expect-error Secrets accept string values.
	expect(() => provide(token, adapter)).toThrow(/string override/u);
});
