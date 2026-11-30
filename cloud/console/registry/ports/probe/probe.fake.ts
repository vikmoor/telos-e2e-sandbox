import type { Probe, ProbeResult } from "./probe.port.ts";

/** Tests: answer from a table of URLs; unknown URLs are unreachable. */
export class FakeProbe implements Probe {
	readonly answers = new Map<string, ProbeResult>();

	up(url: string): void {
		this.answers.set(url, { ok: true, status: 200, detail: "HTTP 200" });
	}

	down(url: string, detail = "connection refused"): void {
		this.answers.set(url, { ok: false, detail });
	}

	async get(url: string): Promise<ProbeResult> {
		return this.answers.get(url) ?? { ok: false, detail: "unreachable" };
	}

	/** Databases answer unless told otherwise, so a test names only the ones that are down. */
	readonly databasesDown = new Map<string, string>();

	async database(url: string): Promise<ProbeResult> {
		const detail = this.databasesDown.get(url);
		return detail === undefined
			? { ok: true, detail: "connected" }
			: { ok: false, detail };
	}
}
