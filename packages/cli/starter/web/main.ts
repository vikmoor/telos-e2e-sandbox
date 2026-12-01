import { ApiError, configureBrowserApi } from "telos/browser";
import { notes } from "~telos/browser";
import "./style.css";

configureBrowserApi({ baseUrl: "/api" });

const form = document.querySelector("form");
const button = document.querySelector("button");
const status = document.querySelector("#status");
const list = document.querySelector("ul");
if (!form || !button || !status || !list)
	throw new Error("Notes page is incomplete.");

async function loadNotes(list: HTMLUListElement, status: Element) {
	try {
		const result = await notes.list();
		list.replaceChildren(
			...result.notes.map((note) => {
				const item = document.createElement("li");
				const title = document.createElement("h2");
				const body = document.createElement("p");
				title.textContent = note.title;
				body.textContent = note.body;
				item.append(title, body);
				return item;
			}),
		);
		status.textContent = result.notes.length ? "" : "No notes yet.";
	} catch {
		status.textContent = "Could not load notes. Refresh to try again.";
	}
}

form.addEventListener("submit", async (event) => {
	event.preventDefault();
	const data = new FormData(form);
	button.disabled = true;
	status.textContent = "";
	try {
		await notes.create({
			title: String(data.get("title")),
			body: String(data.get("body")),
		});
		form.reset();
		await loadNotes(list, status);
	} catch (error) {
		status.textContent =
			error instanceof ApiError ? error.message : "Could not save the note.";
	} finally {
		button.disabled = false;
	}
});

void loadNotes(list, status);
