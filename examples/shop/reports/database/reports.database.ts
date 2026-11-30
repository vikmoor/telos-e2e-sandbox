import { database } from "telos/database";
import { schema } from "./schema/index.ts";

/** The reports module's own store. Placed independently of the shop's database in stage configuration. */
export const reportsDb = database("Reports", {
	migrations: "./migrations",
	schema,
});
