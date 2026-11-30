// Sandbox PR #1 preview verification 2026-11-30T21:33:30.036Z
import { defineModule } from "telos/module";
import { db } from "./database/notes.database.ts";
import { noteRepository } from "./database/repositories/notes.repository.ts";
import { create } from "./features/create/create.api.ts";
import { get } from "./features/get/get.api.ts";
import { list } from "./features/list/list.api.ts";
import { listNotesReader } from "./features/list/list.reader.ts";
import { remove } from "./features/remove/remove.api.ts";
import { update } from "./features/update/update.api.ts";
import { notifications } from "./ports/notifications/notifications.port.ts";
import { webhookUrl } from "./ports/notifications/notifications.secrets.ts";

export default defineModule({
	name: "notes",
	endpoints: { create, get, list, remove, update },
	databases: [db],
	ports: [notifications],
	repositories: [noteRepository],
	readers: [listNotesReader],
	secrets: [webhookUrl],
});
