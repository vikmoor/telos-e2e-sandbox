import { database } from "telos/database";
import { schema } from "./schema/index.ts";

export const db = database("Notes", { migrations: "./migrations", schema });
