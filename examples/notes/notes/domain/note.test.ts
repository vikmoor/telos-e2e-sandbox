import { expect, it } from "vitest";
import { validateTitle } from "./note.ts";

it("requires a non-blank title", () => {
	expect(validateTitle("Hello")).toEqual({ ok: true, value: "Hello" });
	expect(validateTitle("   ")).toMatchObject({
		ok: false,
		kind: "titleRequired",
	});
});
