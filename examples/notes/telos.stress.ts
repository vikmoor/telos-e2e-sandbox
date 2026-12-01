import { setTimeout as delay } from "node:timers/promises";
import { stress } from "telos/stress";
import { stats } from "./.telos/gen/~telos/clients.ts";

export const slowSummary = stress("Slow Notes summary", {
	burst: 3,
	maxP95Ms: 5000,
	async run() {
		await delay(35);
		return stats.summary();
	},
});
