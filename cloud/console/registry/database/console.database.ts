import { database } from "telos/database";
import { schema } from "./schema/index.ts";

export const consoleDb = database("Console", {
	migrations: "./migrations",
	schema,
});
