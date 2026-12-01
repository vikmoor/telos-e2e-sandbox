import type { AnyApiEndpoint, InputOf } from "../api/index.ts";

export type Cadence =
	| { readonly cron: string; readonly everyMs?: never; readonly every?: never }
	| { readonly everyMs: number; readonly cron?: never; readonly every?: never };

type AuthorCadence =
	| Cadence
	| {
			readonly every: `${number} ${"minute" | "hour" | "day"}${"" | "s"}`;
			readonly cron?: never;
			readonly everyMs?: never;
	  };

type ScheduleOptions<C extends AuthorCadence = Cadence> = C & {
	readonly input?: unknown;
	readonly overlap?: "skip" | "queue";
	readonly environments?: Readonly<Record<string, C | false>>;
};

export type ScheduleDefinition = ScheduleOptions & {
	readonly kind: "schedule";
	readonly name: string;
	readonly command: AnyApiEndpoint;
};

export type RegisteredSchedule = ScheduleOptions & {
	readonly id: string;
	readonly operation: string;
};

type CommandInput<C extends AnyApiEndpoint> = Parameters<C> extends []
	? { readonly input?: never }
	: { readonly input: InputOf<C> };

export function schedule<C extends AnyApiEndpoint>(
	name: string,
	options: ScheduleOptions<AuthorCadence> & {
		readonly command: C;
	} & CommandInput<NoInfer<C>>,
): ScheduleDefinition {
	return Object.freeze({
		...normalizeSchedule(name, options),
		command: options.command,
		kind: "schedule" as const,
		name,
	});
}

const MINUTE = 60_000;

function cronField(source: string, min: number, max: number): Set<number> {
	const values = new Set<number>();
	for (const part of source.split(",")) {
		const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/u.exec(part);
		if (!match?.[1]) throw new Error(`Invalid cron field "${source}".`);
		const [, range, stepText] = match;
		const step = Number(stepText ?? 1);
		const [start = Number.NaN, end = stepText === undefined ? start : max] =
			range === "*" ? [min, max] : range.split("-").map(Number);
		if (
			!Number.isSafeInteger(start) ||
			!Number.isSafeInteger(end) ||
			start < min ||
			end > max ||
			end < start ||
			step < 1 ||
			!Number.isSafeInteger(step)
		)
			throw new Error(`Invalid cron field "${source}".`);
		for (let value = start; value <= end; value += step) values.add(value);
	}
	return values;
}

function parseCron(expression: string) {
	const [minute, hour, dayOfMonth, month, dayOfWeek, extra] = expression
		.trim()
		.split(/\s+/u);
	if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek || extra)
		throw new Error("Use a five-field UTC cron expression.");
	const minutes = cronField(minute, 0, 59);
	const hours = cronField(hour, 0, 23);
	const days = cronField(dayOfMonth, 1, 31);
	const months = cronField(month, 1, 12);
	const weekdays = cronField(dayOfWeek, 0, 7);
	const matchBoth = dayOfMonth.startsWith("*") || dayOfWeek.startsWith("*");
	function matchesDay(date: Date): boolean {
		const day = days.has(date.getUTCDate());
		const weekday = date.getUTCDay();
		const week = weekdays.has(weekday) || (weekday === 0 && weekdays.has(7));
		return (
			months.has(date.getUTCMonth() + 1) &&
			(matchBoth ? day && week : day || week)
		);
	}
	return { minutes, hours, matchesDay };
}

function cronMatcher(expression: string): (at: number) => boolean {
	const { minutes, hours, matchesDay } = parseCron(expression);
	return (at) => {
		const date = new Date(at);
		return (
			minutes.has(date.getUTCMinutes()) &&
			hours.has(date.getUTCHours()) &&
			matchesDay(date)
		);
	};
}

function normalizeCadence({ cron, everyMs, every }: AuthorCadence): Cadence {
	if (
		cron !== undefined &&
		everyMs === undefined &&
		every === undefined &&
		typeof cron === "string"
	) {
		parseCron(cron);
		return { cron };
	}
	if (cron === undefined) {
		if (everyMs === undefined && typeof every === "string") {
			const duration = /^(\d+) (minute|hour|day)s?$/u.exec(every);
			if (duration) {
				const minutes =
					duration[2] === "day" ? 1440 : duration[2] === "hour" ? 60 : 1;
				const interval = Number(duration[1]) * minutes * MINUTE;
				if (Number.isSafeInteger(interval) && interval >= MINUTE)
					return { everyMs: interval };
			}
		}
		if (
			every === undefined &&
			Number.isSafeInteger(everyMs) &&
			everyMs !== undefined &&
			everyMs >= MINUTE
		)
			return { everyMs };
	}
	throw new Error(
		'Specify one cadence: cron, every (such as "15 minutes"), or everyMs (an integer of at least 60000).',
	);
}

/** Normalize static authoring syntax in the declaration and compiler. */
export function normalizeSchedule(
	name: string,
	options: ScheduleOptions<AuthorCadence>,
): ScheduleOptions {
	if (!/^[a-z][a-z0-9-]*$/u.test(name))
		throw new Error("Schedule name must be lowercase kebab-case.");
	const cadence = normalizeCadence(options);
	const { input, overlap, environments } = options;
	if (overlap !== undefined && overlap !== "queue" && overlap !== "skip")
		throw new Error('Schedule overlap must be "skip" or "queue".');
	const normalized = {
		...cadence,
		...(input === undefined ? {} : { input }),
		...(overlap === undefined ? {} : { overlap }),
	};
	if (environments === undefined) return normalized;
	if (
		!environments ||
		typeof environments !== "object" ||
		Array.isArray(environments)
	)
		throw new Error("Schedule environments must be an object.");
	return {
		...normalized,
		environments: Object.fromEntries(
			Object.entries(environments).map(([name, override]) => {
				if (override === false) return [name, false];
				if (
					!override ||
					typeof override !== "object" ||
					Object.keys(override).some(
						(key) => key !== "cron" && key !== "everyMs" && key !== "every",
					)
				)
					throw new Error(
						"Schedule environment overrides accept a cadence or false.",
					);
				return [name, normalizeCadence(override)];
			}),
		),
	};
}

export function validateSchedule(
	name: string,
	options: ScheduleOptions<AuthorCadence>,
): void {
	normalizeSchedule(name, options);
}

export function cadenceFor(
	schedule: RegisteredSchedule,
	environment: string,
): Cadence | false {
	const overrides = schedule.environments;
	return overrides && Object.hasOwn(overrides, environment)
		? (overrides[environment] ?? schedule)
		: schedule;
}

/** First matching UTC slot strictly after now. */
export function nextSlot(cadence: Cadence, now: number): number | undefined {
	if (cadence.everyMs !== undefined)
		return (Math.floor(now / cadence.everyMs) + 1) * cadence.everyMs;
	const { matchesDay, hours, minutes } = parseCron(cadence.cron);
	const offsets = [...hours]
		.flatMap((hour) =>
			[...minutes].map((minute) => (hour * 60 + minute) * MINUTE),
		)
		.sort((a, b) => a - b);
	const dayMs = 1440 * MINUTE;
	const firstDay = Math.floor(now / dayMs) * dayMs;
	// Gregorian leap-day schedules can have an eight-year gap at a century boundary.
	for (let day = firstDay; day <= firstDay + 8 * 366 * dayMs; day += dayMs) {
		if (!matchesDay(new Date(day))) continue;
		const offset = offsets.find((offset) => day + offset > now);
		if (offset !== undefined) return day + offset;
	}
	return undefined;
}

export function occurrenceId(schedule: string, scheduledFor: number): string {
	return `${schedule}@${new Date(scheduledFor).toISOString()}`;
}

export function currentSlot(cadence: Cadence, now: number): number | undefined {
	if (cadence.everyMs !== undefined) {
		const slot = Math.floor(now / cadence.everyMs) * cadence.everyMs;
		return now - slot < MINUTE ? slot : undefined;
	}
	const minute = Math.floor(now / MINUTE) * MINUTE;
	return cronMatcher(cadence.cron)(minute) ? minute : undefined;
}

/** Enumerate a half-open time range with bounded scan and result sizes. */
export function backfillSlots(
	cadence: Cadence,
	from: number,
	to: number,
	now: number,
): number[] {
	if (
		!Number.isSafeInteger(from) ||
		!Number.isSafeInteger(to) ||
		from < 0 ||
		to <= from ||
		to > now ||
		to - from > 31 * 24 * 60 * MINUTE
	)
		throw new Error(
			"Backfill needs a past, half-open range of at most 31 days.",
		);
	const step = cadence.everyMs ?? MINUTE;
	const matches =
		cadence.cron === undefined ? () => true : cronMatcher(cadence.cron);
	const slots: number[] = [];
	for (let at = Math.ceil(from / step) * step; at < to; at += step) {
		if (!matches(at)) continue;
		if (slots.length >= 1000)
			throw new Error(
				"Backfill exceeds 1000 occurrences. Use a smaller range.",
			);
		slots.push(at);
	}
	return slots;
}
