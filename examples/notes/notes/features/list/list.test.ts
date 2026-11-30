import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import type { Note } from "~notes/domain/note.ts";

const app = useTestApp();

it("lists newest first and honours the limit query param", async () => {
	await app.json("POST", "/notes", { title: "One" });
	app.clock.advance("1s");
	await app.json("POST", "/notes", { title: "Two" });
	const limited = await app.json<{ notes: Note[] }>("GET", "/notes?limit=1");
	expect(limited.body.notes.map((note) => note.title)).toEqual(["Two"]);
	const all = await app.json<{ notes: Note[] }>("GET", "/notes");
	expect(all.body.notes.map((note) => note.title)).toEqual(["Two", "One"]);
});

it("starts every test with an empty database and the clock reset", async () => {
	expect(
		(await app.json<{ notes: Note[] }>("GET", "/notes")).body.notes,
	).toEqual([]);
	expect(app.clock.iso()).toBe("2026-01-01T00:00:00.000Z");
});
