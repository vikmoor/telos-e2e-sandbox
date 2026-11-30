import { port } from "telos/port";

export type ProbeResult = {
	readonly ok: boolean;
	readonly status?: number;
	readonly detail: string;
};

/** What the console needs to ask whether a deployed URL, or a database, answers. */
export interface Probe {
	get(url: string): Promise<ProbeResult>;
	/** Whether a Postgres connection URL accepts a connection and a query, from where the console runs. */
	database(url: string): Promise<ProbeResult>;
}

export const probe = port<Probe>("Probe", {
	default: async () => new (await import("./probe.fetch.ts")).FetchProbe(),
	local: async () =>
		process.env.TELOS_CONSOLE_DEMO === "1" && !process.env.TELOS_CONSOLE_HOST
			? new (await import("./probe.fake.ts")).FakeProbe()
			: new (await import("./probe.fetch.ts")).FetchProbe(),
	test: async () => new (await import("./probe.fake.ts")).FakeProbe(),
});
