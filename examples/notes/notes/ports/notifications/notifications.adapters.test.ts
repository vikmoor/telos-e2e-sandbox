import { constructAdapter, provide } from "telos/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type NoteEvent, notifications } from "./notifications.port.ts";
import { webhookUrl } from "./notifications.secrets.ts";

const event: NoteEvent = { kind: "noteCreated", noteId: "n1", title: "Hello" };

describe("webhook adapter (default)", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("posts each event as JSON and surfaces failures", async () => {
		const fetch = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal("fetch", fetch);
		const adapter = await constructAdapter(notifications, "default", {
			overrides: [provide(webhookUrl, "https://hooks.example.com/notes")],
		});
		await adapter.notify(event);
		expect(fetch).toHaveBeenCalledWith(
			"https://hooks.example.com/notes",
			expect.objectContaining({ method: "POST", body: JSON.stringify(event) }),
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("", { status: 502 })),
		);
		await expect(
			(
				await constructAdapter(notifications, "default", {
					overrides: [provide(webhookUrl, "https://hooks.example.com/notes")],
				})
			).notify(event),
		).rejects.toThrow(/502/u);
	});
});

describe("console adapter (local)", () => {
	it("prints the event", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		await (await constructAdapter(notifications, "local")).notify(event);
		expect(log).toHaveBeenCalledWith(expect.stringContaining("noteCreated"));
		log.mockRestore();
	});
});
