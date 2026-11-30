import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import type { Note } from "~notes/domain/note.ts";
import { notes } from "~telos/clients";

const app = useTestApp();

it("returns a note by id over HTTP and through the client, or 404", async () => {
	const created = await notes.create({ title: "Typed" });
	const fetched = await app.json<Note>("GET", `/notes/${created.id}`);
	expect(fetched.body).toEqual(created);
	expect((await notes.get({ id: created.id })).title).toBe("Typed");
	await expect(
		notes.get({ id: "00000000-0000-0000-0000-000000000000" }),
	).rejects.toMatchObject({
		code: "noteNotFound",
		status: 404,
	});
});
