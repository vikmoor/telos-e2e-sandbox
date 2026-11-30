import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { notes, stats } from "~telos/clients";

const app = useTestApp();

it("summarises notes by calling the notes module", async () => {
	expect(await stats.summary()).toEqual({ count: 0, latestTitle: null });
	await notes.create({ title: "A" });
	app.clock.advance("1s");
	await notes.create({ title: "B" });
	const summary = await app.json<{ count: number; latestTitle: string | null }>(
		"GET",
		"/stats",
	);
	expect(summary.body).toEqual({ count: 2, latestTitle: "B" });
});
