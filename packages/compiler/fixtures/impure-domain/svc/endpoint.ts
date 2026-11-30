import { api } from "telos/api";
import { thing } from "./domain/thing.ts";

export const x = api({ mode: "query" }, async () => JSON.stringify(thing(1)));
