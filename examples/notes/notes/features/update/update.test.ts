import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import type { Note } from "~notes/domain/note.ts";
import { notes } from "~telos/clients";

const app = useTestApp();

it("edits fields and bumps updatedAt from the clock", async () => {
	const created = await notes.create({ title: "First" });
	app.clock.advance("5m");
	const updated = await app.json<Note>("PATCH", `/notes/${created.id}`, {
		body: "edited",
	});
	expect(updated.body.body).toBe("edited");
	expect(new Date(updated.body.updatedAt).toISOString()).toBe(
		"2026-01-01T00:05:00.000Z",
	);
	expect(updated.body.createdAt).toBe(created.createdAt);
});

it("rejects a blank title and unknown ids", async () => {
	const created = await notes.create({ title: "First" });
	expect(
		(await app.json("PATCH", `/notes/${created.id}`, { title: " " })).status,
	).toBe(422);
	expect(
		(
			await app.json("PATCH", "/notes/00000000-0000-0000-0000-000000000000", {
				body: "x",
			})
		).status,
	).toBe(404);
});
