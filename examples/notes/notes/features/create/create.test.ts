import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import type { Note } from "~notes/domain/note.ts";

const app = useTestApp();

it("creates a note with timestamps from the clock", async () => {
	const created = await app.json<Note>("POST", "/notes", {
		title: "First",
		body: "hello",
	});
	expect(created.status).toBe(200);
	expect(created.body).toMatchObject({ title: "First", body: "hello" });
	expect(new Date(created.body.createdAt).toISOString()).toBe(
		"2026-01-01T00:00:00.000Z",
	);
	expect(created.body.updatedAt).toBe(created.body.createdAt);
});

it("rejects invalid input before the handler runs, and blank titles in the domain", async () => {
	const wrongType = await app.json("POST", "/notes", { title: 5 });
	expect(wrongType.status).toBe(400);
	expect(wrongType.body).toEqual({
		error: {
			code: "bad_request",
			message: "Invalid request",
			details: [{ path: "$.title", message: "expected string" }],
		},
	});
	const blank = await app.json("POST", "/notes", { title: " " });
	expect(blank.status).toBe(422);
	expect(blank.body).toMatchObject({ error: { code: "titleRequired" } });
});
