import {
	createContext,
	type ComponentPropsWithRef,
	type DependencyList,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { sameReading } from "./reading.ts";
import { currentHash, useConsoleHash } from "./router.ts";
import { describe, isUnauthorized, signOut } from "./session.ts";

export type Loaded<T> =
	| { readonly state: "loading" }
	| { readonly state: "error"; readonly message: string }
	| { readonly state: "ready"; readonly value: T };

/**
 * Load once per dependency change; a 401 signs the user out so the sign-in page appears.
 * `kept`: what is read again and again (a poll) keeps the reading it has when the next says the
 * same, so nothing redraws for it, and keeps it over a failed reading, which the next look retries.
 */
export function useLoad<T>(
	load: () => Promise<T>,
	deps: DependencyList,
	{ kept = false }: { readonly kept?: boolean } = {},
): [Loaded<T>, () => void] {
	const [result, setResult] = useState<Loaded<T>>({ state: "loading" });
	const [tick, setTick] = useState(0);
	// Only a reading of the same thing again keeps what it has: another thing's reading never does.
	const lastDeps = useRef<DependencyList | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: deps are the caller's cache key
	useEffect(() => {
		let live = true;
		const again =
			kept &&
			lastDeps.current !== null &&
			lastDeps.current.length === deps.length &&
			lastDeps.current.every((dep, i) => Object.is(dep, deps[i]));
		lastDeps.current = deps;
		setResult((current) => (current.state === "ready" ? current : { state: "loading" }));
		load().then(
			(value) =>
				live &&
				setResult((current) =>
					again && current.state === "ready" && sameReading(current.value, value)
						? current
						: { state: "ready", value },
				),
			(error: unknown) => {
				if (isUnauthorized(error)) void signOut();
				if (live)
					setResult((current) =>
						again && current.state === "ready"
							? current
							: { state: "error", message: describe(error) },
					);
			},
		);
		return () => {
			live = false;
		};
	}, [...deps, tick]);
	const reload = useCallback(() => setTick((n) => n + 1), []);
	return [result, reload];
}

export function Show<T>({
	of,
	children,
	skeleton = 3,
	retry,
}: {
	readonly of: Loaded<T>;
	readonly children: (value: T) => ReactNode;
	readonly skeleton?: number;
	/** Shown after the error, usually a button that loads again. */
	readonly retry?: ReactNode;
}) {
	if (of.state === "loading") return <Skeleton lines={skeleton} />;
	if (of.state === "error")
		return (
			<>
				<ErrorNotice>{of.message}</ErrorNotice>
				{retry}
			</>
		);
	return <>{children(of.value)}</>;
}

export function ErrorNotice({ className, ...props }: ComponentPropsWithRef<"p">) {
	return (
		<p {...props} className={className ? `notice error ${className}` : "notice error"} role="alert" />
	);
}

export function Skeleton({ lines = 3 }: { readonly lines?: number }) {
	return (
		<div className="list-tight" style={{ padding: "0.5rem 0" }}>
			{Array.from({ length: lines }, (_, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
				<span key={i} className="skeleton" style={{ width: `${90 - i * 17}%` }} />
			))}
		</div>
	);
}

export function when(iso: string): string {
	return new Date(iso).toLocaleString(undefined, {
		dateStyle: "medium",
		timeStyle: "short",
	});
}

export function ago(iso: string): string {
	const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
	const abs = Math.abs(seconds);
	const unit =
		abs < 60 ? [abs, "s"] : abs < 3600 ? [Math.round(abs / 60), "m"] : abs < 86400 ? [Math.round(abs / 3600), "h"] : [Math.round(abs / 86400), "d"];
	return seconds >= 0 ? `${unit[0]}${unit[1]} ago` : `in ${unit[0]}${unit[1]}`;
}

export function Page({
	title,
	sub,
	crumbs,
	actions,
	fill,
	children,
}: {
	readonly title: ReactNode;
	readonly sub?: ReactNode;
	readonly crumbs?: readonly { readonly label: string; readonly href?: string }[];
	readonly actions?: ReactNode;
	/** The last child fills the rest of the window, edge to edge, as a canvas does. */
	readonly fill?: boolean;
	readonly children: ReactNode;
}) {
	return (
		<div className={fill ? "page fill" : "page"}>
			<header>
				{crumbs && (
					<nav className="crumbs">
						{crumbs.map((crumb, i) => (
							<span key={crumb.label} className="inline">
								{i > 0 && <span className="sep">/</span>}
								{crumb.href ? <a href={crumb.href}>{crumb.label}</a> : <span>{crumb.label}</span>}
							</span>
						))}
					</nav>
				)}
				<div className="page-head">
					<div className="titles">
						<h1>{title}</h1>
						{sub && <div className="sub">{sub}</div>}
					</div>
					{actions && <div className="actions">{actions}</div>}
				</div>
			</header>
			{children}
		</div>
	);
}

export function Card({
	title,
	hint,
	actions,
	flush,
	children,
}: {
	readonly title?: ReactNode;
	readonly hint?: ReactNode;
	readonly actions?: ReactNode;
	readonly flush?: boolean;
	readonly children: ReactNode;
}) {
	return (
		<section className="card">
			{(title || actions) && (
				<div className="card-head">
					<h2>{title}</h2>
					{hint && <span className="hint">{hint}</span>}
					{actions}
				</div>
			)}
			<div className={flush ? "card-body flush" : "card-body"}>{children}</div>
		</section>
	);
}

export function Tabs({ items, active, label }: { readonly items: readonly { readonly key: string; readonly label: string; readonly href: string; readonly badge?: ReactNode }[]; readonly active: string; readonly label?: string }) {
	return (
		<nav className="tabs" aria-label={label}>
			{items.map((item) => (
				<a key={item.key} href={item.href} className={item.key === active ? "active" : undefined} aria-current={item.key === active ? "page" : undefined}>
					{item.label}{item.badge && <>{" "}{item.badge}</>}
				</a>
			))}
		</nav>
	);
}

export function Pill({ tone, children, title }: { readonly tone?: "accent" | "ok" | "warn" | "bad" | undefined; readonly children: ReactNode; readonly title?: string | undefined }) {
	return (
		<span className={tone ? `pill ${tone}` : "pill"} title={title}>
			{children}
		</span>
	);
}

export function Empty({ title, children }: { readonly title?: string; readonly children: ReactNode }) {
	return (
		<div className="empty">
			{title && <h3>{title}</h3>}
			<p>{children}</p>
		</div>
	);
}

export function Button({
	tone,
	size,
	children,
	...rest
}: {
	readonly tone?: "primary" | "danger" | "ghost" | undefined;
	readonly size?: "sm";
	readonly children: ReactNode;
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "className">) {
	return (
		<button type="button" {...rest} className={["btn", tone, size].filter(Boolean).join(" ")}>
			{children}
		</button>
	);
}

export function Field({ label, help, children }: { readonly label: string; readonly help?: ReactNode; readonly children: ReactNode }) {
	return (
		<label className="field">
			<span>{label}</span>
			{children}
			{help && <span className="help">{help}</span>}
		</label>
	);
}

/** Confirm inline rather than with window.confirm: the first click arms, the second acts. */
export function Confirm({ label, armed = "Sure?", onConfirm }: { readonly label: string; readonly armed?: string; readonly onConfirm: () => void }) {
	const [arm, setArm] = useState(false);
	useEffect(() => {
		if (!arm) return;
		const timer = setTimeout(() => setArm(false), 3000);
		return () => clearTimeout(timer);
	}, [arm]);
	return (
		<Button
			size="sm"
			tone={arm ? "danger" : "ghost"}
			onClick={() => {
				if (arm) {
					setArm(false);
					onConfirm();
				} else setArm(true);
			}}
		>
			{arm ? armed : label}
		</Button>
	);
}

/** Something a toast offers to do, such as Undo, with the keys that do it too. */
export type ToastAction = {
	readonly label: string;
	readonly run: () => void;
	/** The shortcut that does the same, shown beside the button: "Ctrl Z". */
	readonly hint?: string | undefined;
};
/** Whether this is a Mac (or iPad), whose keyboard says ⌘ where others say Ctrl. */
export const MAC =
	typeof navigator !== "undefined" &&
	/Mac|iPhone|iPad/u.test(
		(navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ||
			navigator.platform ||
			navigator.userAgent,
	);
/** Whether a finger is the only way to point: no keyboard shortcuts are worth showing. */
export const TOUCH_ONLY =
	typeof matchMedia === "function" &&
	matchMedia("(pointer: coarse)").matches &&
	!matchMedia("(any-pointer: fine)").matches;
/** The keys that undo on the canvas, as a toast's Undo says them; none on a touch screen. */
export const UNDO_HINT: string | undefined = TOUCH_ONLY ? undefined : MAC ? "⌘ Z" : "Ctrl Z";
type Toast = {
	readonly id: number;
	readonly text: string;
	readonly error?: boolean;
	readonly action?: ToastAction | undefined;
	/** The page it belongs to (the address before its query); it goes when the person leaves it. */
	readonly scope?: string | undefined;
	/** What it is about ("history" for undo and redo): a newer one of the same kind replaces it. */
	readonly kind?: string | undefined;
};
/** Show a toast; its id, to take it away early. */
type Push = (
	text: string,
	error?: boolean,
	action?: ToastAction,
	scope?: string,
	kind?: string,
) => number;

/** How many toasts about a page show at once (over a canvas, in the room it keeps for them): the newest. */
const PAGE_TOASTS = 2;
const ToastContext = createContext<{
	readonly push: Push;
	readonly dismiss: (id: number) => void;
}>({ push: () => 0, dismiss: () => undefined });

/** The page an address shows: the route, without the open card or other query. */
const pageOf = (hash: string) => hash.split("?", 1)[0] ?? "";

/** How long a toast stays: one with something to do, long enough to do it. */
const LIFE = { plain: 4000, error: 9000, action: 12000 } as const;

export function ToastProvider({ children }: { readonly children: ReactNode }) {
	const [toasts, setToasts] = useState<readonly Toast[]>([]);
	const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
	// While the pointer or focus is on a toast, none goes: it may be being read or acted on.
	const held = useRef(false);
	const region = useRef<HTMLDivElement>(null);
	// Where focus was before it entered a toast: it goes back there when that toast goes.
	const cameFrom = useRef<HTMLElement | null>(null);
	const dismiss = useCallback((id: number) => {
		const timer = timers.current.get(id);
		if (timer) clearTimeout(timer);
		timers.current.delete(id);
		const inside = region.current?.querySelector(`[data-toast="${id}"]`);
		if (inside?.contains(document.activeElement)) {
			const back = cameFrom.current;
			if (back?.isConnected) back.focus();
			else (document.querySelector<HTMLElement>("main, .canvas") ?? document.body).focus?.();
			held.current = false;
		}
		setToasts((all) => all.filter((t) => t.id !== id));
	}, []);
	const schedule = useCallback(
		(toast: Toast) => {
			const life = toast.action ? LIFE.action : toast.error ? LIFE.error : LIFE.plain;
			timers.current.set(
				toast.id,
				setTimeout(function expire() {
					// Held: look again shortly rather than taking it from under the pointer or focus.
					if (held.current) timers.current.set(toast.id, setTimeout(expire, 1500));
					else dismiss(toast.id);
				}, life),
			);
		},
		[dismiss],
	);
	const push = useCallback<Push>(
		(text, error = false, action, scope, kind) => {
			const id = Date.now() + Math.random();
			const toast = { id, text, error, action, scope, kind };
			setToasts((all) => {
				// A newer one of the same kind on the same page says what the older said: it replaces it.
				const kept = all.filter(
					(t) => !(kind !== undefined && t.kind === kind && t.scope === scope && !t.error),
				);
				// About a page, only the newest few show: older ones go first, errors last.
				const next = [...kept, toast];
				const paged = next.filter((t) => t.scope !== undefined && t.scope === scope);
				const over = paged.length - PAGE_TOASTS;
				const drop = new Set(
					over > 0
						? [...paged.filter((t) => !t.error), ...paged.filter((t) => t.error)]
								.filter((t) => t.id !== id)
								.slice(0, over)
								.map((t) => t.id)
						: [],
				);
				for (const gone of all)
					if (!next.includes(gone) || drop.has(gone.id)) {
						const timer = timers.current.get(gone.id);
						if (timer) clearTimeout(timer);
						timers.current.delete(gone.id);
					}
				return next.filter((t) => !drop.has(t.id));
			});
			schedule(toast);
			return id;
		},
		[schedule],
	);
	// A toast about one page (an environment's canvas) does not follow the person to another.
	const page = pageOf(useConsoleHash());
	useEffect(() => {
		setToasts((all) => all.filter((toast) => toast.scope === undefined || toast.scope === page));
	}, [page]);
	const value = useMemo(() => ({ push, dismiss }), [push, dismiss]);
	const errors = toasts.filter((toast) => toast.error);
	const notes = toasts.filter((toast) => !toast.error);
	const view = (toast: Toast) => (
		<div key={toast.id} data-toast={toast.id} className={toast.error ? "toast error" : "toast"}>
			<span>{toast.text}</span>
			{toast.action && (
				<button
					type="button"
					className="toast-action"
					aria-keyshortcuts={toast.action.hint?.replace(/ /gu, "+").replace("⌘", "Meta").replace("Ctrl", "Control")}
					onClick={() => {
						dismiss(toast.id);
						toast.action?.run();
					}}
				>
					{toast.action.label}
					{toast.action.hint && <kbd className="toast-hint">{toast.action.hint}</kbd>}
				</button>
			)}
		</div>
	);
	return (
		<ToastContext.Provider value={value}>
			{children}
			<div
				ref={region}
				className="toasts"
				onPointerEnter={() => {
					held.current = true;
				}}
				onPointerLeave={() => {
					held.current = region.current?.contains(document.activeElement) ?? false;
				}}
				onFocus={(event) => {
					held.current = true;
					if (event.relatedTarget instanceof HTMLElement && !region.current?.contains(event.relatedTarget))
						cameFrom.current = event.relatedTarget;
				}}
				onBlur={(event) => {
					if (!(event.relatedTarget instanceof Node && region.current?.contains(event.relatedTarget)))
						held.current = false;
				}}
			>
				{/* Errors are said at once; the rest when the reader is free. */}
				<div role="alert">{errors.map(view)}</div>
				<div role="status" aria-live="polite">
					{notes.map(view)}
				</div>
			</div>
		</ToastContext.Provider>
	);
}

export function useToast() {
	return useContext(ToastContext).push;
}

/** Take a toast away before its time: what it offered can no longer be done. */
export function useDismissToast() {
	return useContext(ToastContext).dismiss;
}

/**
 * Toasts about the page showing now: cleared when the person goes to
 * another page, and at most two at a time. One given a `kind` ("history")
 * replaces an older one of that kind.
 */
export function usePageToast(): (
	text: string,
	error?: boolean,
	action?: ToastAction,
	kind?: string,
) => number {
	const { push } = useContext(ToastContext);
	return useCallback(
		(text, error, action, kind) => push(text, error, action, pageOf(currentHash()), kind),
		[push],
	);
}

/** Run an action, toast the outcome, and refresh. */
export function useAction(reload?: () => void) {
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const run = useCallback(
		async <T,>(
			action: () => Promise<T>,
			/** What to say once it is done; a function when that depends on the result. */
			success: string | ((result: T) => string),
		) => {
			setBusy(true);
			try {
				const result = await action();
				toast(typeof success === "function" ? success(result) : success);
				reload?.();
			} catch (error) {
				toast(describe(error), true);
			} finally {
				setBusy(false);
			}
		},
		[reload, toast],
	);
	return { run, busy };
}

/**
 * Run a form's action with its error shown beside the form rather than as a
 * toast: `busy` while it runs, and on failure `errorView`, focused so it is
 * read out. A 401 signs the user out. `text` words the failure; forms that
 * show only the server's message pass `messageOf`.
 */
export function useInlineAction(text: (failure: unknown) => string = describe) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const errorRef = useRef<HTMLParagraphElement>(null);
	useEffect(() => {
		if (error && !busy) errorRef.current?.focus();
	}, [error, busy]);
	const run = async (action: () => Promise<void>) => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			await action();
		} catch (failure) {
			if (isUnauthorized(failure)) void signOut();
			setError(text(failure));
		} finally {
			setBusy(false);
		}
	};
	return {
		busy,
		run,
		setError,
		errorView: error ? (
			<ErrorNotice ref={errorRef} tabIndex={-1}>
				{error}
			</ErrorNotice>
		) : null,
	};
}
