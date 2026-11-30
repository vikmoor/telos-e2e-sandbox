/**
 * The canvas's one viewport policy, as pure maths (the hook that applies it
 * is `useViewport.ts`). The canvas never changes zoom by itself after its
 * first paint: only the person (wheel, pinch, buttons, keys) and explicit
 * commands (Fit, Auto layout, Reset) do.
 *
 * - First paint fits every card into the free area (the canvas less what
 *   floats over it) at no less than a readable zoom; when they do not all fit
 *   at that zoom, it is used and the content's top left goes to the free
 *   area's. A returning visitor's last view is put back instead, unless no
 *   card would be visible in it.
 * - Selecting a card, or a card arriving that was asked for here, pans by the
 *   least amount that brings it whole into the free area; closing its drawer
 *   pans back by as much (unless the view was moved by hand meanwhile), then
 *   only as far as shows a card that arrived meanwhile. A card arriving from
 *   elsewhere moves nothing; nor does anything else.
 * - The view kept for the next visit is always the person's own: the view
 *   less any automatic pan a drawer still has outstanding (`baseView`).
 * - Fit shows every card in the free area, below the readable zoom if need be.
 * - A resize re-applies the automatic rule only while the view is still
 *   exactly what that rule left.
 */

export type Rect = {
	readonly left: number;
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
};
export type Viewport = {
	readonly x: number;
	readonly y: number;
	readonly zoom: number;
};

/** Which edge of the canvas something floating over it takes room from. */
export type Overlay = {
	readonly side: "top" | "bottom" | "left" | "right";
	readonly rect: Rect;
};

/**
 * The zoom below which a card's title (0.95rem of 15px: 14.25px) reads at
 * under 12px: 12 / 14.25 ≈ 0.84, rounded up. First paint never goes below it.
 */
export const READABLE_ZOOM = 0.85;
/** The zoom a fit never goes above: cards at their own size. */
export const MAX_FIT_ZOOM = 1;
/** Room kept between the cards and the canvas's edges or anything floating over it. */
export const GAP = 20;

export const width = (r: Rect) => r.right - r.left;
export const height = (r: Rect) => r.bottom - r.top;

export const intersects = (a: Rect, b: Rect) =>
	a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Whether `inner` lies whole inside `outer` (to within half a pixel). */
export const inside = (inner: Rect, outer: Rect) =>
	inner.left >= outer.left - 0.5 &&
	inner.right <= outer.right + 0.5 &&
	inner.top >= outer.top - 0.5 &&
	inner.bottom <= outer.bottom + 0.5;

/** The rectangle around them all; null for none. */
export function boundsOf(rects: readonly Rect[]): Rect | null {
	if (rects.length === 0) return null;
	return {
		left: Math.min(...rects.map((r) => r.left)),
		top: Math.min(...rects.map((r) => r.top)),
		right: Math.max(...rects.map((r) => r.right)),
		bottom: Math.max(...rects.map((r) => r.bottom)),
	};
}

/** A rectangle on the canvas (in its own units) where the viewport shows it on screen. */
export const onScreen = (view: Viewport, r: Rect): Rect => ({
	left: r.left * view.zoom + view.x,
	top: r.top * view.zoom + view.y,
	right: r.right * view.zoom + view.x,
	bottom: r.bottom * view.zoom + view.y,
});

/**
 * The free area: the canvas (from 0,0 to its size) less a band along each
 * edge as deep as whatever floats over that edge reaches in, and a gap. Every
 * card inside it is clear of every overlay.
 */
export function freeArea(
	canvas: { readonly width: number; readonly height: number },
	overlays: readonly Overlay[],
	gap = GAP,
): Rect {
	const reach = (side: Overlay["side"]) => {
		const on = overlays.filter(
			(o) => o.side === side && width(o.rect) > 0 && height(o.rect) > 0,
		);
		if (!on.length) return 0;
		switch (side) {
			case "top":
				return Math.max(...on.map((o) => o.rect.bottom));
			case "bottom":
				return canvas.height - Math.min(...on.map((o) => o.rect.top));
			case "left":
				return Math.max(...on.map((o) => o.rect.right));
			case "right":
				return canvas.width - Math.min(...on.map((o) => o.rect.left));
		}
	};
	const left = reach("left") + gap;
	const top = reach("top") + gap;
	// Never less than a sliver, so the maths below stays defined on a tiny canvas.
	const right = Math.max(left + 40, canvas.width - reach("right") - gap);
	const bottom = Math.max(top + 40, canvas.height - reach("bottom") - gap);
	return { left, top, right, bottom };
}

/** The zoom at which `content` just fits `free`. */
const fitting = (content: Rect, free: Rect) =>
	Math.min(
		width(free) / Math.max(1, width(content)),
		height(free) / Math.max(1, height(content)),
	);

/** The view showing `content` at `zoom`, centred in `free`. */
const centred = (content: Rect, free: Rect, zoom: number): Viewport => ({
	x:
		free.left + (width(free) - width(content) * zoom) / 2 - content.left * zoom,
	y:
		free.top + (height(free) - height(content) * zoom) / 2 - content.top * zoom,
	zoom,
});

/**
 * Explicit Fit: every card in the free area, centred, at no more than their
 * own size, going below the readable zoom when that is what it takes (the
 * person asked to see everything), down to `min`.
 */
export function fitAll(content: Rect, free: Rect, min: number): Viewport {
	return centred(
		content,
		free,
		Math.max(min, Math.min(MAX_FIT_ZOOM, fitting(content, free))),
	);
}

/**
 * The automatic view (first paint, Auto layout, Reset, and a resize of a view
 * nobody moved): every card in the free area when that keeps them readable;
 * otherwise the readable zoom with the content's top left at the free area's.
 * A narrow screen's one column is instead fitted to the free area's width (at
 * no less than readable) and read from its top, centred across.
 */
export function firstView(
	content: Rect,
	free: Rect,
	{
		readable = READABLE_ZOOM,
		narrow = false,
		focus,
	}: {
		readonly readable?: number;
		readonly narrow?: boolean;
		/**
		 * A card that should be seen first (what blocks a deploy, or waits on it): when not everything
		 * fits, the view from the top left pans by the least amount that shows it whole.
		 */
		readonly focus?: Rect | null | undefined;
	} = {},
): Viewport {
	const fit = Math.min(MAX_FIT_ZOOM, fitting(content, free));
	if (fit >= readable) return centred(content, free, fit);
	if (narrow) {
		const zoom = Math.max(
			readable,
			Math.min(MAX_FIT_ZOOM, width(free) / Math.max(1, width(content))),
		);
		return {
			x:
				free.left +
				Math.max(0, (width(free) - width(content) * zoom) / 2) -
				content.left * zoom,
			y: free.top - content.top * zoom,
			zoom,
		};
	}
	const topLeft = {
		x: free.left - content.left * readable,
		y: free.top - content.top * readable,
		zoom: readable,
	};
	return focus ? panToShow(topLeft, focus, free) : topLeft;
}

/**
 * The least pan that brings `target` (on the canvas) whole into `free`; the
 * zoom is kept. When it cannot fit whole, its top left is brought in.
 */
export function panToShow(view: Viewport, target: Rect, free: Rect): Viewport {
	const r = onScreen(view, target);
	let dx = 0;
	let dy = 0;
	if (r.right > free.right) dx = free.right - r.right;
	if (r.left + dx < free.left) dx = free.left - r.left;
	if (r.bottom > free.bottom) dy = free.bottom - r.bottom;
	if (r.top + dy < free.top) dy = free.top - r.top;
	return dx === 0 && dy === 0
		? view
		: { x: view.x + dx, y: view.y + dy, zoom: view.zoom };
}

/**
 * The view as the person left it: the view now less the automatic pan a drawer made and has not
 * put back yet (`session`: the view before the first such pan and after the last). With none
 * outstanding (no pan made, or the person moved the view by hand since), the view now. The zoom is
 * never changed by such a pan.
 */
export function baseView(
	now: Viewport,
	session:
		| { readonly before: Viewport; readonly after: Viewport }
		| null
		| undefined,
): Viewport {
	if (!session) return now;
	return {
		x: now.x - (session.after.x - session.before.x),
		y: now.y - (session.after.y - session.before.y),
		zoom: now.zoom,
	};
}

/** Whether any of the cards would be seen, at least in part, in the free area. */
export const anyVisible = (
	view: Viewport,
	cards: readonly Rect[],
	free: Rect,
) => cards.some((card) => intersects(onScreen(view, card), free));

/** The same view, to within what a person could see. */
export const sameView = (a: Viewport, b: Viewport) =>
	Math.abs(a.x - b.x) < 0.5 &&
	Math.abs(a.y - b.y) < 0.5 &&
	Math.abs(a.zoom - b.zoom) < 0.0005;

/** A saved view worth putting back: finite, at a zoom the canvas allows, and showing at least one card. */
export function restorable(
	saved: Viewport | null | undefined,
	cards: readonly Rect[],
	free: Rect,
	zoom: { readonly min: number; readonly max: number },
): saved is Viewport {
	if (!saved) return false;
	if (![saved.x, saved.y, saved.zoom].every(Number.isFinite)) return false;
	if (saved.zoom < zoom.min || saved.zoom > zoom.max) return false;
	return anyVisible(saved, cards, free);
}
