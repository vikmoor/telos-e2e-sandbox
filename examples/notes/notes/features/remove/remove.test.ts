import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { notes } from "~telos/clients";

const app = useTestApp();

it("deletes once and then reports 404", async () => {
	const created = await notes.create({ title: "Gone" });
	expect((await app.json("DELETE", `/notes/${created.id}`)).status).toBe(204);
	expect((await app.json("DELETE", `/notes/${created.id}`)).status).toBe(404);
	await expect(notes.get({ id: created.id })).rejects.toMatchObject({
		code: "noteNotFound",
	});
});
