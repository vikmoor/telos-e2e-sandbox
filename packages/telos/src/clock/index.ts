import { createLazyHandle } from "../internal/runtime/handle.ts";
import { recordStoryboardInstant } from "../internal/runtime/storyboard.ts";

/** The application's source of time. Read it here, never from `new Date()`. */
export interface Clock {
	now(): Date;
	iso(): string;
	timestamp(): number;
}

export const CLOCK_RESOURCE_KEY = "clock";

export const clock: Clock & { readonly kind: "clock" } = createLazyHandle<
	Clock,
	{ kind: "clock" }
>(CLOCK_RESOURCE_KEY, { kind: "clock" });

export class SystemClock implements Clock {
	now(): Date {
		return new Date();
	}
	iso(): string {
		return this.now().toISOString();
	}
	timestamp(): number {
		return Date.now();
	}
}

/** The default instant a test clock starts at. Fixed so tests are deterministic. */
export const TEST_EPOCH = "2026-01-01T00:00:00.000Z";

const UNITS: Record<string, number> = {
	ms: 1,
	s: 1000,
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
};

/** Parse `"90s"`, `"2h"`, `"1d"`, `"250ms"`, or a number of milliseconds. */
export function durationMs(duration: number | string): number {
	if (typeof duration === "number") return duration;
	const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/u.exec(duration.trim());
	const unit = match?.[2] ? UNITS[match[2]] : undefined;
	if (!match || unit === undefined) {
		throw new Error(
			`Invalid duration "${duration}". Use a number of milliseconds or e.g. "30s", "5m", "2h", "1d".`,
		);
	}
	return Number(match[1]) * unit;
}

/** A clock that holds still until told otherwise. */
export class TestClock implements Clock {
	private current: number;
	private readonly initial: number;

	constructor(at: string | number | Date = TEST_EPOCH) {
		this.initial = new Date(at).getTime();
		if (Number.isNaN(this.initial))
			throw new Error(`Invalid clock start "${String(at)}".`);
		this.current = this.initial;
	}
	now(): Date {
		return new Date(this.current);
	}
	iso(): string {
		return this.now().toISOString();
	}
	timestamp(): number {
		return this.current;
	}
	/** Jump to an instant. */
	set(at: string | number | Date): void {
		const next = new Date(at).getTime();
		if (Number.isNaN(next)) throw new Error(`Invalid instant "${String(at)}".`);
		const from = this.iso();
		this.current = next;
		recordStoryboardInstant({
			kind: "clock",
			target: "clock",
			method: "set",
			meta: { from, to: this.iso() },
		});
	}
	/** Move forward by a duration such as `"1h"` or a number of milliseconds. */
	advance(duration: number | string): void {
		const from = this.iso();
		const deltaMs = durationMs(duration);
		this.current += deltaMs;
		recordStoryboardInstant({
			kind: "clock",
			target: "clock",
			method: "advance",
			meta: {
				delta: typeof duration === "string" ? duration : `${deltaMs}ms`,
				from,
				to: this.iso(),
			},
		});
	}
	/** Return to the instant the clock was created with. */
	reset(): void {
		this.current = this.initial;
	}
}
