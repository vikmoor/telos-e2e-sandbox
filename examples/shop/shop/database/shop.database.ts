import { database } from "telos/database";
import { schema } from "./schema/index.ts";

export const db = database("Shop", {
	migrations: "./migrations",
	schema,
	idempotency: true,
	outbox: true,
});
