import { createTestApp, type TestApp } from "telos/testing";
import { afterEach, expect, it } from "vitest";
import { notes } from "~telos/clients";
import { RecordingNotifier } from "./notifications.recording.ts";

let app: TestApp | undefined;
afterEach(async () => {
	await app?.dispose();
	app = undefined;
});

it("notifies the channel when a note is created", async () => {
	const recorder = new RecordingNotifier();
	app = await createTestApp({ ports: { Notifications: recorder } });
	const created = await notes.create({ title: "Ping" });
	expect(recorder.events).toEqual([
		{ kind: "noteCreated", noteId: created.id, title: "Ping" },
	]);
});

it("does not notify when the command fails", async () => {
	const recorder = new RecordingNotifier();
	app = await createTestApp({ ports: { Notifications: recorder } });
	await expect(notes.create({ title: " " })).rejects.toMatchObject({
		code: "titleRequired",
	});
	expect(recorder.events).toEqual([]);
});

it("rejects overrides for ports that are not declared", async () => {
	await expect(createTestApp({ ports: { Payments: {} } })).rejects.toThrow(
		/No port named "Payments"/u,
	);
});

it("keeps the note when the channel fails after commit", async () => {
	const failing = {
		async notify() {
			throw new Error("webhook down");
		},
	};
	app = await createTestApp({ ports: { Notifications: failing } });
	const created = await notes.create({ title: "Still saved" });
	expect((await notes.get({ id: created.id })).title).toBe("Still saved");
});
