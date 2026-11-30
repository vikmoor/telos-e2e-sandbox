import type { ProviderSummary, Receipt } from "~registry/domain/catalog.ts";

/** What lists show about one recorded deploy: everything but the full receipt. Its id is the deploy time, which the host keys history by. */
export type DeploySummary = {
	readonly id: string;
	/**
	 * The stage the receipt was written under: an environment's name or a
	 * preview's. Kept under this name because the summary is stored on run
	 * records and archived history; the run's `target` says which it is.
	 */
	readonly environment: string;
	readonly provider: string;
	readonly catalogFingerprint: string;
	readonly deployedAt: string;
	readonly commit?: string;
	readonly runtimes: readonly {
		readonly name: string;
		readonly url?: string;
		readonly provider?: string;
	}[];
	readonly webApps: readonly {
		readonly name: string;
		readonly url?: string;
		readonly provider?: string;
	}[];
	readonly databases: readonly {
		readonly name: string;
		readonly applied: readonly string[];
		readonly provider?: string;
	}[];
	/** From the receipt, or derived from each resource's provider when the receipt predates provider summaries. */
	readonly providers: readonly ProviderSummary[];
	readonly details: Readonly<Record<string, string>>;
};

type Kind = ProviderSummary["kinds"][number];

/** Older receipts only name a provider per resource; group those so the console still has something to show. */
function derivedProviders(receipt: Receipt): ProviderSummary[] {
	const byName = new Map<string, Set<Kind>>();
	const note = (name: string | undefined, kind: Kind) => {
		if (!name) return;
		const kinds = byName.get(name) ?? new Set<Kind>();
		kinds.add(kind);
		byName.set(name, kinds);
	};
	for (const d of receipt.databases) note(d.provider, "database");
	for (const r of receipt.runtimes) note(r.provider, "runtime");
	for (const w of receipt.webApps) note(w.provider, "webApp");
	return [...byName].map(([name, kinds]) => ({
		name,
		main: receipt.provider === name,
		kinds: [...kinds],
		requiredSecrets: [],
	}));
}

const provider = (entry: { readonly provider?: string }) =>
	entry.provider ? { provider: entry.provider } : {};

export function summarize(receipt: Receipt): DeploySummary {
	return {
		id: receipt.deployedAt,
		environment: receipt.stage,
		provider: receipt.provider,
		catalogFingerprint: receipt.catalogFingerprint,
		deployedAt: receipt.deployedAt,
		...(receipt.commit ? { commit: receipt.commit } : {}),
		runtimes: receipt.runtimes.map((r) => ({
			name: r.name,
			...(r.url ? { url: r.url } : {}),
			...provider(r),
		})),
		webApps: receipt.webApps.map((w) => ({
			name: w.name,
			...(w.url ? { url: w.url } : {}),
			...provider(w),
		})),
		databases: receipt.databases.map((d) => ({
			name: d.name,
			applied: d.applied ?? [],
			...provider(d),
		})),
		providers: receipt.providers ?? derivedProviders(receipt),
		details: receipt.details ?? {},
	};
}

/** The first URL a person would open: the web app's, else the runtime's. */
export function urlOf(
	summary: Pick<DeploySummary, "webApps" | "runtimes"> | undefined,
): string | undefined {
	return (
		summary?.webApps.find((w) => w.url)?.url ??
		summary?.runtimes.find((r) => r.url)?.url
	);
}
