import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { notes } from "~telos/clients";

const app = useTestApp();

it("creates a note and reads it back through the generated client", async () => {
	const created = await notes.create({ title: " First note ", body: "Hello" });
	expect(created).toMatchObject({ title: "First note", body: "Hello" });
	expect((await notes.list()).notes).toEqual([created]);
});

it("serves typed HTTP routes and rejects a blank title", async () => {
	expect(await app.json("GET", "/notes")).toMatchObject({
		status: 200,
		body: { notes: [] },
	});
	expect(await app.json("POST", "/notes", { title: " " })).toMatchObject({
		status: 422,
		body: { error: { code: "titleRequired" } },
	});
});
