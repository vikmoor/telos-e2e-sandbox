import { lazy, Suspense } from "react";
import { CanvasSkeleton } from "./CanvasSkeleton.tsx";
import type { EnvironmentCanvasProps } from "./EnvironmentCanvas.tsx";

export type { EnvironmentCanvasProps, OpenEnvironment } from "./EnvironmentCanvas.tsx";
export type { DeployGuard } from "./useDirtyForms.tsx";

// The canvas and its graph library load when a page first shows one, not with the console.
const Loaded = lazy(() =>
	import("./EnvironmentCanvas.tsx").then((module) => ({ default: module.EnvironmentCanvas })),
);

/** An environment's (or preview's) canvas, loaded on first use. */
export function EnvironmentCanvas(props: EnvironmentCanvasProps) {
	return (
		<Suspense
			fallback={<CanvasSkeleton embedded={props.embedded} />}
		>
			<Loaded {...props} />
		</Suspense>
	);
}
