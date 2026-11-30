import type { Host } from "telos/platform";
import { loadConfig } from "./config.ts";
import { destroyStage } from "./destroy.ts";
import { previewHost, previewStatuses } from "./previews.ts";

/** What the reaper did about one expired preview. */
export type ReapResult = {
	readonly stage: string;
	readonly outcome: "destroyed" | "would-destroy" | "skipped" | "failed";
	readonly detail: string;
};

/**
 * Destroy every preview past its TTL. Each is re-read from the host right
 * before teardown, so a preview renewed by a deploy since the listing is
 * left alone. A failed destroy is recorded on the preview and the reaper
 * moves on; the next run retries it.
 */
export async function reapPreviews(options: {
	readonly root: string;
	readonly application: string;
	readonly now?: Date;
	readonly dryRun?: boolean;
	readonly log?: (message: string) => void;
}): Promise<readonly ReapResult[]> {
	const config = await loadConfig(options.root);
	return reapExpired({
		host: previewHost(options.root, config),
		application: options.application,
		...(options.now ? { now: options.now } : {}),
		...(options.dryRun ? { dryRun: options.dryRun } : {}),
		...(options.log ? { log: options.log } : {}),
		destroy: (stage) =>
			destroyStage({
				root: options.root,
				stage,
				...(options.log ? { log: options.log } : {}),
			}),
	});
}

/** `reapPreviews` with its host and destroy step injectable. */
export async function reapExpired(options: {
	readonly host: Host;
	readonly application: string;
	readonly destroy: (stage: string) => Promise<unknown>;
	readonly now?: Date;
	readonly dryRun?: boolean;
	readonly log?: (message: string) => void;
}): Promise<readonly ReapResult[]> {
	const { host, application } = options;
	const now = options.now ?? new Date();
	const log = options.log ?? (() => undefined);
	const previews = await host.records.listPreviews(application);
	const statuses = previewStatuses(
		await host.records.listReceipts(application),
		previews,
		now,
	);
	const results: ReapResult[] = [];
	for (const status of statuses) {
		if (!status.expired) continue;
		const stage = status.preview.name;
		if (options.dryRun) {
			results.push({
				stage,
				outcome: "would-destroy",
				detail: `expired ${status.preview.expiresAt}`,
			});
			continue;
		}
		// The listing may be stale: a deploy since then renews the TTL, a destroy removes the receipt and record.
		const current = await host.records.getReceipt(application, stage);
		const record = await host.records.getPreview(application, stage);
		const [fresh] = previewStatuses(
			current ? [current] : [],
			record ? [record] : [],
			now,
		);
		if (!fresh) {
			results.push({ stage, outcome: "skipped", detail: "already gone" });
			continue;
		}
		if (!fresh.expired) {
			results.push({
				stage,
				outcome: "skipped",
				detail: `renewed, now expires ${fresh.preview.expiresAt}`,
			});
			continue;
		}
		log(`destroying ${stage} (expired ${fresh.preview.expiresAt})`);
		try {
			await options.destroy(stage);
			results.push({ stage, outcome: "destroyed", detail: "" });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const attempts = (fresh.preview.cleanup?.attempts ?? 0) + 1;
			const cleanup = {
				attempts,
				failedAt: now.toISOString(),
				error: message,
			};
			// Only over the record read before the destroy, so one removed or renewed meanwhile is left alone.
			const recorded = await host.records.putPreviewIfUnchanged(
				application,
				{ ...fresh.preview, cleanup },
				fresh.preview,
			);
			results.push({
				stage,
				outcome: "failed",
				detail: `${message} (attempt ${attempts}${recorded ? "" : "; its record changed meanwhile and was left as it is"})`,
			});
		}
	}
	return results;
}
