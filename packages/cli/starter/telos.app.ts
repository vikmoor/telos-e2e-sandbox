import { defineApplication } from "telos/app";
import notes from "./notes/notes.module.ts";
import { notesWeb } from "./web/notes.web.ts";

export default defineApplication({
	name: "telos-starter",
	modules: [notes],
	webApps: [notesWeb],
});
