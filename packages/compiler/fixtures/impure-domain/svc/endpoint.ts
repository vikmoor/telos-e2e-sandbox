import { query } from "telos/api";
import { thing } from "./domain/thing.ts";

export const x = query({}, async () => JSON.stringify(thing(1)));
