import { fail, type Outcome, ok } from "telos/support";

export interface Note {
	readonly id: string;
	readonly title: string;
	readonly body: string;
	readonly createdAt: string;
	readonly updatedAt: string;
}

/** A note always has a non-blank title. */
export function validateTitle(title: string): Outcome<string, "titleRequired"> {
	return title.trim() === ""
		? fail("titleRequired", "Title is required")
		: ok(title);
}
