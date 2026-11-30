import type { Probe, ProbeResult } from "./probe.port.ts";

const TIMEOUT_MS = 5000;
const DATABASE_TIMEOUT_MS = 8000;

/** Production: one GET with a short timeout. Any 2xx or 3xx is healthy. */
export class FetchProbe implements Probe {
	async get(url: string): Promise<ProbeResult> {
		try {
			const response = await fetch(url, {
				signal: AbortSignal.timeout(TIMEOUT_MS),
				redirect: "manual",
			});
			return {
				ok: response.status < 400,
				status: response.status,
				detail: `HTTP ${response.status}`,
			};
		} catch (error) {
			return {
				ok: false,
				detail: error instanceof Error ? error.message : String(error),
			};
		}
	}

	async database(url: string): Promise<ProbeResult> {
		try {
			const { openDeployedDatabase } = await import("telos/internal/deployed");
			const connection = await Promise.race([
				openDeployedDatabase(url),
				new Promise<never>((_resolve, reject) =>
					setTimeout(
						() => reject(new Error("no answer after 8 seconds")),
						DATABASE_TIMEOUT_MS,
					),
				),
			]);
			await connection.migrations.query("select 1");
			return { ok: true, detail: "connected" };
		} catch (error) {
			// A driver's message can repeat the URL it was given; the password must not travel back.
			const detail = error instanceof Error ? error.message : String(error);
			return { ok: false, detail: detail.replaceAll(url, "the URL") };
		}
	}
}
