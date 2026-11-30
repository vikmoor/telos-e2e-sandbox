import { putStoredReceipt } from "telos/platform/fixtures";
import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { memoryHost } from "~registry/ports/host/host.memory.ts";
import { registry } from "~telos/clients";
import { receiptOf } from "./support.ts";

const host = memoryHost();
const app = useTestApp({
	secrets: { ConsoleSessionKey: "k" },
	ports: { Host: host },
});

it("in-process callers are trusted, since no request stands behind them", async () => {
	await putStoredReceipt(host.records, "shop", receiptOf());
	const { environments } = await registry.listEnvironments({ project: "shop" });
	expect(environments).toHaveLength(1);
	expect(app.clock.iso()).toBe("2026-01-01T00:00:00.000Z");
});
