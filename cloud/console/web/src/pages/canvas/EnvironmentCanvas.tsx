import {
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { registry } from "~telos/browser";
import { currentHash, href, navigateHash } from "../../router.ts";
import { useLive } from "../../live.ts";
import { Button, UNDO_HINT, useDismissToast, usePageToast } from "../../ui.tsx";
import { phaseOf, type Resource } from "../resources/status.ts";
import { ADDABLE, AddMenu, COPY_DATABASES, suggestedDatabase } from "./AddMenu.tsx";
import { type Answers, previousOf } from "./bindings.ts";
import { type Fix, fixOf, placeOf } from "./blockers.ts";
import { CanvasCorner, CanvasEmpty, useAddShortcuts } from "./CanvasCorner.tsx";
import { type Adding, CanvasDialogs } from "./CanvasDialogs.tsx";
import { CanvasSkeleton } from "./CanvasSkeleton.tsx";
import { CardDrawer, type DrawerContext } from "./CardDrawer.tsx";
import { cardMenuItems } from "./cardMenu.tsx";
import { Drawer, DrawerEdits, type DrawerTab } from "./Drawer.tsx";
import type { DeployProgress } from "./deployWords.ts";
import { HealthSection } from "./EnvironmentStatus.tsx";
import { type Change, databaseId, ENVIRONMENT_CARD } from "./graph.ts";
import { PanelIcon, PlusIcon } from "./icons.tsx";
import { Menu, type MenuItem } from "./Menu.tsx";
import { type Blocker, type DeployAction, PendingBar } from "./PendingBar.tsx";
import { discardWords, type PendingItem } from "./pending.ts";
import { canvasKey } from "./saved.ts";
import { selectionOf, withAdd } from "./selection.ts";
import { Surface } from "./Surface.tsx";
import { useBindingEdits } from "./useBindingEdits.ts";
import { useCanvasModel } from "./useCanvasModel.ts";
import { useCanvasReads } from "./useCanvasReads.ts";
import { type DeployGuard, useDirtyForms } from "./useDirtyForms.tsx";
import { useLines } from "./useLines.tsx";
import { useResourceActions } from "./useResourceActions.ts";
import { valuesOf } from "./runsOn.ts";
import { useRunsOnEdits } from "./useRunsOnEdits.ts";
import { useSelection } from "./useSelection.ts";
import { useSettingsRevision } from "./useSettingsRevision.ts";
import { useAddSteps } from "./useAddSteps.ts";
import { useUndoHistory } from "./undo.ts";
import "./canvas.css";

/** The environment's own drawer: release, readiness, and whatever else the page that holds the canvas knows. */
export type EnvironmentDetails = {
	readonly title: string;
	readonly subtitle: ReactNode;
	readonly tabs: readonly DrawerTab[];
};

/** Opens the environment's own drawer, at one of its tabs. */
export type OpenEnvironment = (view?: string) => void;

export type EnvironmentCanvasProps = {
	readonly project: string;
	/** The stage: an environment's name, or a preview's. */
	readonly environment: string;
	/** For a preview: the environment it copies, where its databases are changed. */
	readonly previewBase?: string | undefined;
	/** A project without one only holds resources. */
	readonly hasRepository: boolean;
	/**
	 * Changes when what the canvas shows may have changed without it doing
	 * anything: a deploy finished, requirements were read again. The canvas
	 * reads itself again, keeping where it is looking, the open drawer, and
	 * its undo.
	 */
	readonly refreshKey?: string | undefined;
	/** The corner summary, given a way to open the environment's drawer. */
	readonly summary?: ((open: OpenEnvironment) => ReactNode) | undefined;
	/** Anything the page must say over the canvas, each in one short line. */
	readonly notices?: ((open: OpenEnvironment) => ReactNode) | undefined;
	readonly details?: EnvironmentDetails | undefined;
	readonly deploy?: DeployAction | undefined;
	/** A deploy of the environment on its way, or the last one failed: shown on each card it changes. */
	readonly progress?: DeployProgress | null | undefined;
	/** Set to what asks about unsaved drawer forms before a deploy: every Deploy goes through it. */
	readonly deployGuard?: { current: DeployGuard | null } | undefined;
	/**
	 * Set to what takes the person to what blocks Deploy (its card, opened and in view; or the page
	 * or tab where it is fixed): the page's header says what blocks it as a link that does this.
	 */
	readonly blockerLink?: { current: (() => void) | null } | undefined;
	/** Shown inside a page rather than filling it. */
	readonly embedded?: boolean;
	/** Optional PR infrastructure diff overlay: highlights changed cards (`New`/`Edited`) and dims unchanged ones. */
	readonly prChanges?: ReadonlyMap<string, Change> | undefined;
	/** Optional baseline catalog fingerprint so Database Schema drawer highlights PR-added tables/columns. */
	readonly compareTo?: string | undefined;
	/** Optional applied migrations per database name (from receipt) for the Schema drawer. */
	readonly appliedMigrationsByDb?: ReadonlyMap<string, readonly string[]> | undefined;
	/** Optional callback invoked when the user clicks "Configure binding" on an unbound database card in a PR. */
	readonly onConfigureBinding?: ((declaredName: string) => void) | undefined;
	/** The page's own dialogs, drawn over the canvas rather than after it. */
	readonly children?: ReactNode;
};

/**
 * Everything in one environment (or preview) as cards on a canvas: the
 * application's runtimes and web apps, each database resource, and a line
 * for each binding. Creating, inspecting, changing, and deleting happen
 * here, in the Add menu and in each card's drawer.
 */
export function EnvironmentCanvas({
	project,
	environment,
	previewBase,
	hasRepository,
	refreshKey = "",
	summary,
	notices,
	details,
	deploy,
	deployGuard,
	blockerLink,
	progress = null,
	embedded = false,
	prChanges,
	compareTo,
	appliedMigrationsByDb,
	onConfigureBinding,
	children,
}: EnvironmentCanvasProps) {
	// One settings revision for every save the canvas makes, moved on by each save's answer.
	const { revisions, known: knownRevision } = useSettingsRevision(project);
	const reads = useCanvasReads(project, environment, refreshKey, revisions);
	const { application, instances, config, connections, health, reload } = reads;
	const [selection, select, forgetSelection] = useSelection();
	const drawerId = useId();
	const [adding, setAdding] = useState<Adding | null>(null);
	const [copying, setCopying] = useState(false);
	const [copyDismissed, setCopyDismissed] = useState(false);
	// The delete dialog's database. Only a delete confirmed (`addSteps.deleted`) counts the card as
	// gone: one whose dialog is merely open and is deleted elsewhere closes it, saying so.
	const [deleting, setDeleting] = useState<Resource | null>(null);
	// Cards asked to be deleted, and cards just asked for that have not arrived yet: an address naming
	// one of them is not a mistake to tell anyone about.
	const gone = useRef(new Set<string>());
	const arriving = useRef(new Map<string, number>());
	/** The service whose runs-on form is open in its drawer. */
	const [runsOnEditing, setRunsOnEditing] = useState<string | null>(null);
	const [addOpen, setAddOpen] = useState(false);
	// Add database here, from the canvas's own menu: where the new card goes.
	const addHere = useRef<{ readonly x: number; readonly y: number } | null>(null);
	// The card the last action asked for (an add done again, Keep it): kept whole in view.
	const [keepShown, setKeepShown] = useState<{ readonly id: string } | null>(null);
	const [placeNext, setPlaceNext] = useState<{
		readonly id: string;
		readonly at: { readonly x: number; readonly y: number };
	} | null>(null);
	const [menu, setMenu] = useState<{
		readonly label: string;
		readonly at: { readonly x: number; readonly y: number };
		readonly items: readonly MenuItem[];
		/** The cards it is about: it closes when one of them goes. */
		readonly cards?: readonly string[];
	} | null>(null);
	// What is open about a card (its menu, a dialog, a line being drawn to it), as the effect that
	// sees cards go reads it: each closes when its card goes.
	const anchored = useRef({ menu, deleting, adding });
	anchored.current = { menu, deleting, adding };
	/** Cards a line was being drawn to or from when they went (the surface let go of the line). */
	const drawingLost = useRef<readonly string[]>([]);
	// "… was deleted elsewhere", said once per card.
	const toldGone = useRef(new Set<string>());

	const undoHistory = useUndoHistory();
	// Which runtimes use each name, for naming a change in the history: "worker → Archive".
	const usersOf = useRef<ReadonlyMap<string, readonly string[]>>(new Map());
	const describe = useCallback(
		(changes: Answers) =>
			Object.entries(changes)
				.map(([declared, resource]) => {
					const users = [...usersOf.current]
						.filter(([, names]) => names.includes(declared))
						.map(([runtime]) => runtime);
					return `${users.length ? users.join(", ") : declared} → ${resource}`;
				})
				.join(", "),
		[],
	);
	// After someone else's save: read the settings again, keeping the canvas and its history.
	const reloadSettings = useMemo(
		() => ({
			label: "Reload settings",
			run: () => {
				reads.reloadConfig();
				reload();
			},
		}),
		[reads.reloadConfig, reload],
	);
	const edits = useBindingEdits({
		project,
		environment,
		instances,
		revisions,
		reload,
		reloadConfig: reads.reloadConfig,
		reloadSettings,
		history: undoHistory,
		describe,
	});
	const view = edits.view;
	// Read before acting on a database (`stillHere`, below): whether it is still here.
	const stillHereRef = useRef<(name: string) => Promise<boolean>>(async () => true);
	const { retrying, retry, endJob, changed } = useResourceActions({
		project,
		environment,
		stillHere: (name) => stillHereRef.current(name),
		working: view?.resources.some((r) => phaseOf(r).working) ?? false,
		reload,
	});
	// Adding a database is a step of the history; deleting one ends every step involving it.
	const addSteps = useAddSteps({
		project,
		environment,
		history: undoHistory,
		changed,
		going: useCallback((name: string) => {
			gone.current.add(databaseId(name));
		}, []),
		arriving: useCallback((name: string) => {
			arriving.current.set(databaseId(name), Date.now());
			gone.current.delete(databaseId(name));
		}, []),
		kept: useCallback((name: string) => setKeepShown({ id: databaseId(name) }), []),
	});
	// A database just added whose create fails: its "Creating…" toast gives way to the failure.
	const resourcesNow = view?.resources;
	const settleAdds = addSteps.settle;
	useEffect(() => {
		if (resourcesNow) settleAdds(resourcesNow, (name) => select({ card: databaseId(name) }));
	}, [resourcesNow, settleAdds, select]);
	// A form in the drawer with unsaved changes: closing it, leaving, or deploying asks first.
	const forDeploy = useRef(false);
	const dirty = useDirtyForms({ onDiscarded: () => setRunsOnEditing(null), forDeploy });
	const { guard, isDirty } = dirty;
	useEffect(() => {
		if (!deployGuard) return;
		deployGuard.current = dirty.guardDeploy;
		return () => {
			deployGuard.current = null;
		};
	}, [deployGuard, dirty.guardDeploy]);
	useEffect(() => {
		if (!blockerLink) return;
		return () => {
			blockerLink.current = null;
		};
	}, [blockerLink]);
	const runsOn = useRunsOnEdits({
		project,
		environment,
		revisions,
		history: undoHistory,
		saved: useCallback(() => {
			reload();
			reads.reloadConfig();
		}, [reload, reads.reloadConfig]),
		reloadSettings,
		forDeploy,
	});

	const readOnly = view !== null && view.base !== null;
	const shortcuts = !readOnly && !embedded;
	// Ctrl K opens Add wherever Add shows: on a preview it says where databases are added.
	useAddShortcuts(!embedded, embedded, setAddOpen);

	const known = connections.state === "ready" ? connections.value.connections : [];
	const checks = health.state === "ready" ? health.value.checks : NO_CHECKS;
	const model = useCanvasModel({
		project,
		environment,
		application,
		view,
		catalog: reads.catalog,
		checks,
		selected: selection?.card,
		readOnly,
		saving: edits.saving,
		progress,
	});
	const { graph, runtimeNames, answers, cardData: rawCardData, cardsById } = model;
	const cardData = useMemo(() => {
		if (!prChanges || prChanges.size === 0) return rawCardData;
		const next = new Map(rawCardData);
		for (const [id, data] of next) {
			const override = prChanges.get(id);
			if (override) {
				next.set(id, { ...data, change: override, dimmed: false });
			} else {
				next.set(id, { ...data, dimmed: true });
			}
		}
		return next;
	}, [rawCardData, prChanges]);
	usersOf.current = runtimeNames;

	// An address naming a card that is not here (deleted, or a link gone stale) opens nothing: the
	// card leaves the address, and unless it was just deleted here, a toast says it is gone.
	const pageToast = usePageToast();
	const dismissToast = useDismissToast();
	// Only readings of this environment count: moving to another one shows the last one's a moment.
	const place = `${project}\u0000${environment}`;
	const lastPlace = useRef(place);
	const leftBehind = useRef<readonly unknown[]>([]);
	// The address this canvas is drawn for: one already moved on to another page (the route
	// changes a moment before the canvas does) is not this canvas's to judge.
	const placePath = useRef(currentHash().split("?")[0]);
	if (lastPlace.current !== place) {
		lastPlace.current = place;
		leftBehind.current = [instances, reads.inventory];
		placePath.current = currentHash().split("?")[0];
	}
	const drawn =
		view !== null &&
		reads.inventory.state === "ready" &&
		reads.catalogReady &&
		!leftBehind.current.includes(instances) &&
		!leftBehind.current.includes(reads.inventory);
	const selectedId = selection?.card ?? null;
	// A database deleted elsewhere (another tab, the CLI) leaves the canvas: the steps involving it
	// leave the history, and its drawer, if open, closes saying so (the effect below closes it
	// silently, as for one deleted here).
	const drawnCards = useRef<{ readonly place: string; readonly ids: ReadonlySet<string> } | null>(null);
	const goneElsewhere = useCallback(
		(id: string, shown: boolean) => {
			const name = id.slice("database:".length);
			gone.current.add(id);
			undoHistory.forget(name);
			// Whatever was open about it closes with it.
			const open = anchored.current;
			let about = shown;
			if (open.menu?.cards?.includes(id)) {
				setMenu(null);
				about = true;
			}
			if (open.deleting?.name === name) {
				setDeleting(null);
				about = true;
			}
			if (open.adding?.change && open.adding.name === name) {
				setAdding(null);
				about = true;
			}
			if (drawingLost.current.includes(id)) about = true;
			if (about && !toldGone.current.has(id)) {
				toldGone.current.add(id);
				pageToast(`${name} was deleted elsewhere`);
			}
		},
		[undoHistory.forget, pageToast],
	);
	useEffect(() => {
		if (!drawn) return;
		const ids = new Set(cardsById.keys());
		const before = drawnCards.current;
		drawnCards.current = { place, ids };
		if (!before || before.place !== place) return;
		for (const id of before.ids) {
			if (ids.has(id) || !id.startsWith("database:") || gone.current.has(id)) continue;
			goneElsewhere(id, selectedId === id);
		}
		drawingLost.current = [];
	}, [drawn, cardsById, place, selectedId, goneElsewhere]);
	/**
	 * Before acting on a database: whether it is still here, read afresh (the canvas looks only every
	 * few seconds). One deleted elsewhere meanwhile is handled quietly, as the canvas noticing would
	 * (what is open about it closes, once said), rather than with the action's refusal.
	 */
	const stillHere = useCallback(
		async (name: string) => {
			try {
				const { resources } = await registry.environmentInstances({ project, environment });
				if (resources.some((r) => r.name === name)) return true;
			} catch {
				// Not known to be gone: the action itself says what it finds.
				return true;
			}
			goneElsewhere(databaseId(name), true);
			reads.reloadInstances();
			return false;
		},
		[project, environment, goneElsewhere, reads.reloadInstances],
	);
	stillHereRef.current = stillHere;
	useEffect(() => {
		if (!drawn || selectedId === null || currentHash().split("?")[0] !== placePath.current)
			return;
		const here =
			selectedId === ENVIRONMENT_CARD ? details !== undefined : cardsById.has(selectedId);
		// Here: an address naming it is fine. (Its asking stays a while: the view, a moment later, goes
		// to a card asked for here.)
		if (here) return;
		const asked = arriving.current.get(selectedId);
		if (asked !== undefined && Date.now() - asked < 20_000) return;
		forgetSelection();
		if (!gone.current.has(selectedId) && selectedId !== ENVIRONMENT_CARD)
			pageToast(`Nothing called ${selectedId.split(":").slice(1).join(":") || selectedId} on this canvas`);
	}, [drawn, selectedId, cardsById, details, forgetSelection, pageToast]);

	// Taking a change back before it is deployed, as a step of the history: a binding through the
	// same save as any other, what a service runs on as the live deploy had it.
	const [reverting, setReverting] = useState(false);
	const revert = async (item: PendingItem) => {
		const how = item.revert;
		if (!how || reverting) return;
		setReverting(true);
		try {
			if (how.kind === "binding")
				// Short: what it said is in the list of changes it leaves.
				await edits.apply(how.changes, `Reverted ${item.title}`);
			else await runsOn.revert(item);
		} finally {
			setReverting(false);
		}
	};

	// Discard all: every change that can be taken back, as one step of the history.
	const discardAll = async () => {
		if (reverting) return;
		const items = model.pending.filter((item) => item.revert !== null);
		const forward: Answers = Object.assign(
			{},
			...items.map((item) => (item.revert?.kind === "binding" ? item.revert.changes : {})),
		);
		const backward = previousOf(answers, forward);
		const runs = items.flatMap((item) =>
			item.revert?.kind === "runs-on" && item.revert.part.target
				? [
						{
							part: item.revert.part,
							now: valuesOf(item.revert.part.target),
							then: valuesOf(item.revert.to),
						},
					]
				: [],
		);
		const step = async (back: boolean) => {
			const bindings = back ? backward : forward;
			if (
				Object.keys(bindings).length > 0 &&
				!(await edits.apply(bindings, undefined, { record: false, quiet: true }))
			)
				return false;
			for (const { part, now, then } of runs)
				try {
					await runsOn.write(part, back ? then : now, back ? now : then);
				} catch (failure) {
					runsOn.refused(failure);
					return false;
				}
			return true;
		};
		setReverting(true);
		try {
			if (!(await step(false))) return;
		} finally {
			setReverting(false);
		}
		const count = `${items.length} change${items.length === 1 ? "" : "s"}`;
		const label = `discard ${count}`;
		let shown: number | undefined;
		const entry = undoHistory.record({
			label,
			touches: [...new Set([...Object.values(forward), ...Object.values(backward)])],
			undo: async () => {
				const ok = await step(true);
				if (ok)
					pageToast(
						`Undid: the ${count} discarded are back, waiting on the next deploy.`,
						false,
						undefined,
						"history",
					);
				return ok;
			},
			redo: async () => {
				const ok = await step(false);
				if (ok)
					pageToast(
						`Redid: ${count} discarded again, as deployed.`,
						false,
						undefined,
						"history",
					);
				return ok;
			},
			onUndone: () => {
				if (shown !== undefined) dismissToast(shown);
			},
		});
		shown = pageToast(
			discardWords(items),
			false,
			{ label: "Undo", hint: UNDO_HINT, run: () => void undoHistory.undoEntry(entry) },
		);
	};

	const open = useCallback(
		(id: string, tab?: string) => guard(() => select(tab ? { card: id, view: tab } : { card: id })),
		[select, guard],
	);
	const close = useCallback(() => guard(() => select(null)), [select, guard]);
	// A link to a card or tab of this canvas (a deploy's "View log", "Progress", the header's "View
	// progress") opens it here as a card opens: its own history entry, asking first about unsaved edits.
	const openRef = useRef(open);
	openRef.current = open;
	useEffect(() => {
		const onClick = (event: MouseEvent) => {
			if (
				event.defaultPrevented ||
				event.button !== 0 ||
				event.metaKey ||
				event.ctrlKey ||
				event.shiftKey ||
				event.altKey
			)
				return;
			const link =
				event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href^='#']") : null;
			const target = link?.getAttribute("href");
			if (!target || target.split("?")[0] !== currentHash().split("?")[0]) return;
			const next = selectionOf(target);
			if (!next) return;
			event.preventDefault();
			openRef.current(next.card, next.view);
		};
		document.addEventListener("click", onClick);
		return () => document.removeEventListener("click", onClick);
	}, []);
	const openEnvironment = useCallback<(view?: string) => void>(
		(tab) => {
			if (details) open(ENVIRONMENT_CARD, tab);
			else navigateHash(href.environment(project, environment, "settings"));
		},
		[details, open, project, environment],
	);

	// The canvas keeps itself current: what another tab, the CLI, or a teammate changed arrives within
	// one look, without a reload (`live.ts`: nothing is asked while the tab is hidden; shown again,
	// focused, or back online, it looks at once). A local edit on its way always wins: no look is
	// taken while one is saved, and a form with unsaved changes keeps the settings it was made from
	// (only the environment's databases and bindings are read meanwhile). Work in flight on a
	// database is already followed, faster (`useResourceActions`). A reading that says the same
	// keeps what is drawn (`useLoad`'s `kept`), so nothing redraws for it.
	const settingsBusy = edits.busy || runsOn.busy !== null || reverting;
	useLive(
		() => {
			if (settingsBusy || revisions.writing) return;
			reads.reloadInstances();
			if (!isDirty()) reads.reloadInventory();
		},
		{ every: LIVE_MS, enabled: !(view?.resources.some((r) => phaseOf(r).working) ?? false) },
	);

	const { drop, connect, refused } = useLines({
		cards: cardsById,
		runtimeNames,
		answers,
		locked: readOnly || edits.busy,
		apply: edits.apply,
		showMenu: setMenu,
	});
	/** The database a job works on, by the job's id: what ending it is said about. */
	const jobOn = (job: string) =>
		view?.resources.find((r) => r.job?.id === job || r.next?.id === job)?.name;
	/** End a job; Keep it (a delete waiting for a create, cancelled) keeps the card whole in view. */
	const endJobOf = (job: string) => {
		const keeping = view?.resources.find((r) => r.next?.id === job)?.name;
		void endJob(job, jobOn(job)).then(() => {
			if (keeping) setKeepShown({ id: databaseId(keeping) });
		});
	};
	/** A card asked for here a moment ago (added, or done again): the view goes to it when it arrives. */
	const arrivedHere = useCallback((id: string) => {
		const asked = arriving.current.get(id);
		return asked !== undefined && Date.now() - asked < 60_000 && !gone.current.has(id);
	}, []);
	const menuFor = (id: string, at: { x: number; y: number }) => {
		const card = cardsById.get(id);
		const data = cardData.get(id);
		if (!card || !data) return;
		const items = cardMenuItems(card, data, readOnly, {
			open,
			editRunsOn: (card) =>
				guard(() => {
					select({ card, view: "runs-on" });
					setRunsOnEditing(card);
				}),
			retry: (resource) => void retry(resource),
			endJob: endJobOf,
			delete: setDeleting,
			add: (name) => setAdding({ name }),
		});
		setMenu({ label: `Actions for ${data.view.title}`, at, items, cards: [id] });
	};

	if (instances.state === "error")
		return (
			<div className="canvas-state" data-embedded={embedded || undefined}>
				<p className="notice error" role="alert">
					{instances.message}
				</p>
				<Button onClick={reload}>Try again</Button>
			</div>
		);
	if (!view || reads.inventory.state === "loading" || !reads.catalogReady)
		return <CanvasSkeleton embedded={embedded} />;
	reads.markDrawn();

	const { resources, base } = view;
	const selectedCard = selection ? cardsById.get(selection.card) : undefined;
	const selectedData = selectedCard ? cardData.get(selectedCard.id) : undefined;
	const environmentOpen = selection?.card === ENVIRONMENT_CARD && details;
	const sources =
		reads.environments.state === "ready"
			? reads.environments.value.environments
					.filter((e) => e.name !== environment && e.resources > 0)
					.map((e) => e.name)
			: [];
	const missingNames = graph.cards.flatMap((card) =>
		card.kind === "name" && card.bindings[0]?.state === "missing" ? [card.resource] : [],
	);
	// With no databases yet but something to copy, offer another environment's set.
	const offerCopy = !readOnly && resources.length === 0 && sources.length > 0;
	const addItems = [
		...missingNames.map(suggestedDatabase),
		...ADDABLE,
		...(offerCopy ? [COPY_DATABASES] : []),
	];
	// The way to what blocks Deploy, beside the bar's Deploy (fix it: Add, Open, Set it); the page's
	// header says what blocks it as a link to where it is (its card, opened and in view).
	const cardIds = new Set(cardsById.keys());
	const fix = deploy?.blocked ? fixOf(deploy.issues ?? [], cardIds) : null;
	const blockedAt = deploy?.blocked ? placeOf(deploy.issues ?? [], cardIds) : null;
	const go = (to: Fix | null) => {
		if (to?.kind === "card") open(to.card);
		else if (to?.kind === "add") setAdding({ name: to.name });
		else if (to?.kind === "page")
			navigateHash(href.environment(project, environment, to.tab));
		else openEnvironment("readiness");
	};
	if (blockerLink) blockerLink.current = deploy?.blocked ? () => go(blockedAt) : null;
	const blocker: Blocker | null = deploy?.blocked
		? {
				text: deploy.blocked,
				action: fix?.label ?? (details ? "Readiness" : "Settings"),
				open: () => go(fix),
			}
		: null;
	// What a first view that cannot show everything shows first: what blocks Deploy, or the first
	// change waiting on a deploy.
	const focusCard = (blockedAt?.kind === "card" ? blockedAt.card : null) ?? model.pending[0]?.card ?? null;
	const context: DrawerContext = {
		project,
		environment,
		previewBase,
		inventory: application,
		view,
		answers,
		config,
		// The configuration read is the settings as they stand only once it carries the revision known.
		configCurrent:
			config.state === "ready" &&
			(knownRevision === null || config.value.revision === knownRevision),
		revisions,
		reloadConfig: reads.reloadConfig,
		connections: known,
		connectionsReady: connections.state === "ready",
		catalog: reads.fingerprints,
		compareTo,
		appliedMigrationsByDb,
		onConfigureBinding,
		namesOf: (runtime) => runtimeNames.get(runtime) ?? [],
		busy: edits.busy,
		saving: edits.saving,
		readOnly,
		declares: model.declares,
		retrying,
		onRetry: (resource) => void retry(resource),
		onEndJob: endJobOf,
		onChangeUrl: (name) => setAdding({ name, change: true }),
		onDelete: setDeleting,
		onBindings: () => {
			if (selection) open(selection.card, "bindings");
		},
		onAdd: (name) => setAdding({ name }),
		onApply: (next) => void edits.apply(next),
		runsOnEditing: selection !== null && runsOnEditing === selection.card,
		onRunsOnEditing: (editing) => setRunsOnEditing(editing && selection ? selection.card : null),
		onRunsOnSaved: () => {
			reads.reloadConnections();
			reload();
			reads.reloadHealth();
		},
		onSaveRunsOn: runsOn.save,
		onOpenCard: open,
	};
	const environmentTabs = details?.tabs.map((tab) =>
		tab.key === "release"
			? {
					...tab,
					content: (
						<>
							{tab.content}
							<HealthSection health={health} onCheck={reads.reloadHealth} />
						</>
					),
				}
			: tab,
	);

	return (
		<DrawerEdits.Provider value={dirty.report}>
			<Surface
				storageKey={(narrow) => canvasKey(project, environment, narrow)}
				cards={graph.cards}
				links={graph.links}
				data={cardData}
				linkState={model.linkState}
				readOnly={readOnly}
				busy={edits.busy}
				selected={selectedCard || environmentOpen ? (selection?.card ?? null) : null}
				drawerId={drawerId}
				onOpen={(id) => {
					if (selection?.card !== id) open(id);
				}}
				onClose={close}
				onMenu={menuFor}
				onUnbind={(declared) => void edits.apply({ [declared]: declared })}
				drop={drop}
				onConnect={connect}
				onRefused={refused}
				onDrawingLost={(ids) => {
					drawingLost.current = ids;
				}}
				embedded={embedded}
				history={undoHistory}
				paneItems={
					shortcuts
						? (at) => [
								{
									key: "add-here",
									label: "Add database here",
									icon: <PlusIcon />,
									onSelect: () => {
										addHere.current = at;
										setAdding({ name: "" });
									},
								},
							]
						: undefined
				}
				placeNext={placeNext}
				keepShown={keepShown}
				arrivedHere={arrivedHere}
				focus={focusCard}
			>
				<CanvasCorner
					summary={summary?.(openEnvironment)}
					notices={notices?.(openEnvironment)}
					health={health}
					onCheckHealth={reads.reloadHealth}
					onHealthDetails={details ? () => openEnvironment("release") : undefined}
					inventoryError={reads.inventory.state === "error" ? reads.inventory.message : null}
					onReadAgain={() => {
						reads.reloadConnections();
						reads.reloadInventory();
					}}
					copyFrom={offerCopy && graph.cards.length > 0 && !copyDismissed ? sources : null}
					onCopy={() => setCopying(true)}
					onDismissCopy={() => setCopyDismissed(true)}
				/>
				{!embedded && (
					<AddMenu
						open={addOpen}
						onOpenChange={setAddOpen}
						items={addItems}
						shortcut={!embedded}
						onChoose={(key) => {
							if (key === COPY_DATABASES.key) setCopying(true);
							else if (key.startsWith("name:")) setAdding({ name: key.slice("name:".length) });
							else setAdding({ name: "" });
						}}
						disabledReason={
							readOnly && base ? (
								<>
									<p>
										Databases are added on <strong>{base}</strong>. This preview gets its own
										copy of each on its deploy, or shares {base}'s, as {base} says.
									</p>
									<a href={withAdd(href.environment(project, base))}>Add a database to {base} →</a>
								</>
							) : undefined
						}
					/>
				)}
				{graph.cards.length === 0 && (
					<CanvasEmpty
						project={project}
						environment={environment}
						readOnly={readOnly}
						hasRepository={hasRepository}
						sources={sources}
						onAdd={() => setAdding({ name: "" })}
						onCopied={changed}
					/>
				)}
				<PendingBar
					changes={model.pending}
					deploy={deploy}
					blocker={blocker}
					onOpen={(id) => (id === ENVIRONMENT_CARD ? openEnvironment() : open(id))}
					onRevert={readOnly ? undefined : (item) => void revert(item)}
					onDiscardAll={readOnly ? undefined : () => void discardAll()}
					reverting={reverting || edits.busy || runsOn.busy !== null}
				/>
				{selectedCard && selectedData && (
					<CardDrawer
						id={drawerId}
						card={selectedCard}
						view={selectedData.view}
						tab={selection?.view}
						dirty={isDirty}
						onView={(tab) => open(selectedCard.id, tab)}
						onClose={close}
						onUnknownView={() => select({ card: selectedCard.id })}
						context={context}
					/>
				)}
				{environmentOpen && environmentTabs && (
					<Drawer
						id={drawerId}
						card={ENVIRONMENT_CARD}
						icon={<PanelIcon />}
						title={details.title}
						subtitle={details.subtitle}
						tabs={environmentTabs}
						view={selection?.view}
						dirty={isDirty}
						onView={(tab) => open(ENVIRONMENT_CARD, tab)}
						onClose={close}
					/>
				)}
				{menu && (
					<Menu label={menu.label} at={menu.at} items={menu.items} onClose={() => setMenu(null)} />
				)}
				<CanvasDialogs
					project={project}
					environment={environment}
					adding={adding}
					copying={copying}
					deleting={deleting}
					taken={resources.map((r) => r.name)}
					suggestions={missingNames}
					sources={sources}
					connections={known}
					connectionsState={connections.state}
					onClose={() => {
						addHere.current = null;
						setAdding(null);
						setCopying(false);
						setDeleting(null);
					}}
					onCreated={(created, change) => {
						const { name, queued } = created;
						setAdding(null);
						if (addHere.current) setPlaceNext({ id: databaseId(name), at: addHere.current });
						addHere.current = null;
						changed(queued);
						arriving.current.set(databaseId(name), Date.now());
						gone.current.delete(databaseId(name));
						// A database added is a step of the history, said with Undo; a URL replaced just says so.
						if (change) pageToast(created.said);
						else {
							addSteps.added(created);
							open(databaseId(name));
						}
					}}
					onChanged={changed}
					stillHere={stillHere}
					onDeleted={(name, queued) => {
						addSteps.deleted(name);
						changed(queued);
					}}
					onBindings={(name) => open(databaseId(name), "bindings")}
				/>
				{dirty.dialogs}
				{children}
			</Surface>
		</DrawerEdits.Provider>
	);
}

/** How often a canvas nobody is changing here looks again for changes made elsewhere. */
export const LIVE_MS = 5000;

/** No health checks to show: the same list each time, so nothing redraws for it. */
const NO_CHECKS: readonly { readonly name: string; readonly kind: string; readonly ok: boolean }[] = [];
