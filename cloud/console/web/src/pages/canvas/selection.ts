/**
 * The card open on a canvas, kept in the hash's query (`?card=database:Shop&view=bindings`)
 * so it can be linked to and the back button closes it. The rest of the
 * hash, the page's own route, is left as it is.
 */
export type Selection = { readonly card: string; readonly view?: string };

export function selectionOf(hash: string): Selection | null {
	const [, query = ""] = hash.split("?", 2);
	const params = new URLSearchParams(query);
	const card = params.get("card");
	if (!card) return null;
	const view = params.get("view");
	return view ? { card, view } : { card };
}

export function withSelection(
	hash: string,
	selection: Selection | null,
): string {
	const [path = "", query = ""] = hash.split("?", 2);
	const params = new URLSearchParams(query);
	params.delete("card");
	params.delete("view");
	if (selection) {
		params.set("card", selection.card);
		if (selection.view) params.set("view", selection.view);
	}
	const rest = params.toString();
	return rest ? `${path}?${rest}` : path;
}

/**
 * How the drawer's history entries are kept: opening a card from the canvas
 * adds one (so Back closes it), marked in its state; opening another while
 * one is open replaces it. Closing goes back over an entry the canvas added,
 * so Back afterwards leaves the page rather than opening the drawer again,
 * and replaces one it did not add (a link that opened the card).
 */
const MARK = "telos.canvasDrawer";

export const openedState = (state: unknown): Record<string, unknown> => ({
	...(typeof state === "object" && state !== null ? state : {}),
	[MARK]: true,
});

export const openedHere = (state: unknown): boolean =>
	typeof state === "object" &&
	state !== null &&
	(state as Record<string, unknown>)[MARK] === true;

/** What a change of the open card does to history. */
export function historyMove(
	from: Selection | null,
	to: Selection | null,
	state: unknown,
): "push" | "replace" | "back" {
	if (to === null)
		return from !== null && openedHere(state) ? "back" : "replace";
	// Another card, or another tab of this one, while one is open: the same entry.
	if (from !== null) return "replace";
	return "push";
}

/** `?add=1`: a link that opens a canvas with its Add menu open (from a preview, to its base). */
export const withAdd = (hash: string) => {
	const [path = "", query = ""] = hash.split("?", 2);
	const params = new URLSearchParams(query);
	params.set("add", "1");
	return `${path}?${params.toString()}`;
};

/** Whether the address asks for the Add menu, and the address without the asking. */
export function takeAdd(hash: string): {
	readonly add: boolean;
	readonly rest: string;
} {
	const [path = "", query = ""] = hash.split("?", 2);
	const params = new URLSearchParams(query);
	const add = params.get("add") === "1";
	params.delete("add");
	const rest = params.toString();
	return { add, rest: rest ? `${path}?${rest}` : path };
}
