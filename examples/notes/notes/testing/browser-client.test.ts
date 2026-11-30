import { ApiError, configureBrowserApi } from "telos/browser";
import { useTestApp } from "telos/testing";
import { beforeAll, expect, it } from "vitest";
import { notes } from "~telos/browser";

const app = useTestApp();
beforeAll(() =>
	configureBrowserApi({ fetch: (input, init) => app.fetch(input, init) }),
);

it("round-trips create, get, update, list, and delete over HTTP", async () => {
	const created = await notes.create({ title: "From the browser", body: "hi" });
	expect(created.title).toBe("From the browser");
	expect(await notes.get({ id: created.id })).toEqual(created);
	const updated = await notes.update({ id: created.id, body: "edited" });
	expect(updated.body).toBe("edited");
	expect((await notes.list({ limit: 1 })).notes.map((note) => note.id)).toEqual(
		[created.id],
	);
	expect(await notes.remove({ id: created.id })).toBeUndefined();
});

it("rebuilds ApiError from the envelope with the declared kind", async () => {
	const error = await notes
		.get({ id: "00000000-0000-0000-0000-000000000000" })
		.catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(ApiError);
	expect(error).toMatchObject({ code: "noteNotFound", status: 404 });
	const invalid = await notes
		.create({ title: 5 as unknown as string })
		.catch((caught: unknown) => caught);
	expect(invalid).toMatchObject({
		code: "bad_request",
		status: 400,
		details: [{ path: "$.title" }],
	});
});
