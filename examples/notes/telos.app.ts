import { defineApplication } from "telos/app";
import notes from "./notes/module.ts";
import stats from "./stats/module.ts";

export default defineApplication({
	name: "notes",
	// Two services instead of one: each runtime deploys and scales on its own.
	// `stats` still calls `notes` through its generated client; the call now
	// crosses from one runtime to the other.
	runtimes: { notes: [notes], stats: [stats] },
});
