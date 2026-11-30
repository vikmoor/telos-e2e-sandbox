import { useCallback, useEffect, useRef } from "react";
import { ApiError } from "telos/browser";
import { registry } from "~telos/browser";
import { useLoad } from "../../ui.tsx";
import type { CatalogShape } from "./graph.ts";
import type { SettingsRevision } from "./revision.ts";

/** Read again and again (the canvas keeps itself current): the same reading keeps what is drawn. */
const KEPT = { kept: true } as const;

/**
 * Everything a canvas reads: the application, the environment's resources
 * and bindings, the workspace's connections, the settings, the other
 * environments, the live deploy's health, and the catalog lines follow.
 * `refreshKey` changing reads it all again. The settings' revision each
 * reading carries is handed to `revisions`, the canvas's one holder of it.
 */
export function useCanvasReads(
	project: string,
	environment: string,
	refreshKey: string,
	revisions: SettingsRevision,
) {
	const [inventory, reloadInventory] = useLoad(
		async () => {
			const token = revisions.reading();
			const value = await registry.environmentApplication({
				project,
				environment,
			});
			revisions.read(value.revision, token);
			return value;
		},
		[project, environment, refreshKey, revisions],
		KEPT,
	);
	const [instances, reloadInstances] = useLoad(
		() => registry.environmentInstances({ project, environment }),
		[project, environment, refreshKey],
		KEPT,
	);
	const [connections, reloadConnections] = useLoad(
		() => registry.listWorkspaceConnections(),
		[],
	);
	const [config, reloadConfig] = useLoad(
		async () => {
			const token = revisions.reading();
			const value = await registry.getConfig({ project });
			revisions.read(value.revision, token);
			return value;
		},
		[project, refreshKey, revisions],
		KEPT,
	);
	// The application's reading carries the settings' revision: the settings themselves are read
	// again only when it moved (someone saved elsewhere), once per revision, and not while the
	// canvas writes them itself (its own write's answer moves the revision on).
	const askedFor = useRef<string | null>(null);
	useEffect(() => {
		if (
			inventory.state !== "ready" ||
			config.state !== "ready" ||
			revisions.writing
		)
			return;
		const revision = inventory.value.revision;
		if (revision === config.value.revision || askedFor.current === revision)
			return;
		askedFor.current = revision;
		reloadConfig();
	}, [inventory, config, revisions, reloadConfig]);
	const [environments] = useLoad(
		() => registry.listEnvironments({ project }),
		[project],
	);
	const application = inventory.state === "ready" ? inventory.value : null;
	// Only something deployed answers health checks: nothing to ask before then.
	const live = !!application?.deployedAt;
	const [health, reloadHealth] = useLoad(
		() =>
			live
				? registry
						.environmentHealth({ project, environment })
						.catch((error: unknown) => {
							if (error instanceof ApiError && error.code === "noCurrentDeploy")
								return { checks: [] };
							throw error;
						})
				: Promise.resolve({ checks: [] }),
		[project, environment, refreshKey, live],
	);
	// Lines follow the latest requirements, which know every runtime and name; the live deploy's when none were read.
	const latestFingerprint = application?.catalog?.fingerprint;
	const deployedFingerprint =
		application?.deployedCatalogFingerprint ?? undefined;
	const fingerprint = latestFingerprint ?? deployedFingerprint;
	const [catalogFor] = useLoad(
		async () => ({
			fingerprint,
			catalog: fingerprint
				? await registry
						.getCatalog({ project, fingerprint })
						.then(({ catalog }) => catalog as CatalogShape)
						.catch(() => null)
				: null,
		}),
		[project, fingerprint],
	);
	// Before the canvas is first drawn, wait for the catalog of the cards read; after, keep the
	// one shown while the next loads, so the canvas never gives way to a skeleton.
	const drawn = useRef(false);
	const catalogReady =
		catalogFor.state === "error" ||
		(catalogFor.state === "ready" &&
			(drawn.current || catalogFor.value.fingerprint === fingerprint));
	const catalog =
		catalogFor.state === "ready" ? catalogFor.value.catalog : null;
	const reload = useCallback(() => {
		reloadInstances();
		reloadInventory();
	}, [reloadInstances, reloadInventory]);
	return {
		inventory,
		reloadInventory,
		instances,
		connections,
		reloadConnections,
		config,
		reloadConfig,
		environments,
		application,
		health,
		reloadHealth,
		catalog,
		catalogReady,
		/** The catalogs cards are read from: the latest requirements', and the live deploy's. */
		fingerprints: { latest: latestFingerprint, deployed: deployedFingerprint },
		/** Read the application and the environment's resources again. */
		reload,
		reloadInstances,
		/** The canvas has been drawn: from now on it keeps what it shows while the next catalog loads. */
		markDrawn: () => {
			drawn.current = true;
		},
	};
}
