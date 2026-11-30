/**
 * What a canvas shows while it, or what it draws, loads: its dotted
 * surface with ghost cards where cards will be, in the console's own
 * styles (the canvas's load with it).
 */
export function CanvasSkeleton({ embedded = false }: { readonly embedded?: boolean | undefined }) {
	return (
		<div className="canvas-loading" data-embedded={embedded || undefined} aria-busy="true">
			<div className="canvas-loading-cards" aria-hidden="true">
				{["a", "b", "c", "d", "e"].map((key) => (
					<span key={key} className="canvas-ghost">
						<span className="canvas-ghost-head">
							<span className="skeleton canvas-ghost-icon" />
							<span className="canvas-ghost-lines">
								<span className="skeleton" style={{ width: "7rem" }} />
								<span className="skeleton" style={{ width: "10rem" }} />
							</span>
						</span>
						<span className="skeleton" style={{ width: "5rem" }} />
					</span>
				))}
			</div>
			<span className="sr-only">Loading the canvas…</span>
		</div>
	);
}
