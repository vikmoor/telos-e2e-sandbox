import { resetResources } from "telos/internal/runtime";
import { constructAdapter } from "telos/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notifications, type ShopEvent } from "./notifications.port.ts";
import { RecordingNotifier } from "./notifications.recording.ts";

const event: ShopEvent = {
	kind: "orderPlaced",
	orderId: "o1",
	totalCents: 450,
};

describe("webhook adapter (default)", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("posts each event as JSON to the configured URL", async () => {
		const fetch = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal("fetch", fetch);
		const adapter = await constructAdapter(notifications, "default", {
			secrets: { ShopWebhookUrl: "https://hooks.example.com/shop" },
		});
		await adapter.notify(event);
		expect(fetch).toHaveBeenCalledWith("https://hooks.example.com/shop", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(event),
		});
	});

	it("throws when the webhook rejects the event", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("nope", { status: 500 })),
		);
		const adapter = await constructAdapter(notifications, "default", {
			secrets: { ShopWebhookUrl: "https://hooks.example.com/shop" },
		});
		await expect(adapter.notify(event)).rejects.toThrow(/responded 500/u);
	});

	it("refuses to construct without a value for the secret", async () => {
		resetResources();
		await expect(constructAdapter(notifications, "default")).rejects.toThrow(
			/secret:ShopWebhookUrl/u,
		);
	});
});

describe("console adapter (local)", () => {
	it("prints the event", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const adapter = await constructAdapter(notifications, "local");
		await adapter.notify(event);
		expect(log).toHaveBeenCalledWith(expect.stringContaining("orderPlaced"));
		log.mockRestore();
	});
});

describe("recording adapter (test)", () => {
	it("keeps every event in order", async () => {
		const adapter = await constructAdapter(notifications, "test");
		expect(adapter).toBeInstanceOf(RecordingNotifier);
		if (!(adapter instanceof RecordingNotifier)) return;
		await adapter.notify(event);
		await adapter.notify({ kind: "orderCancelled", orderId: "o1" });
		expect(
			(adapter as { events: ShopEvent[] }).events.map((item) => item.kind),
		).toEqual(["orderPlaced", "orderCancelled"]);
	});
});
