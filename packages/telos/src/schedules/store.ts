import { randomUUID } from "node:crypto";
import type { MigrationClient } from "../internal/host/migrate.ts";
import { endpointContract } from "../internal/runtime/index.ts";
import { validateInvocation } from "../internal/runtime/invoke.ts";
import {
	backfillSlots,
	cadenceFor,
	currentSlot,
	nextSlot,
	occurrenceId,
	type RegisteredSchedule,
} from "./index.ts";

type Source = "tick" | "backfill" | "manual";
type OccurrenceRow = {
	id: string;
	schedule_id: string;
	operation: string;
	scheduled_for: number | string;
	recorded_at: number | string;
	skipped_at: number | string | null;
	status: "submitted" | "skipped_overlap";
	source: Source;
	job_id: string | null;
	job_status?: string | null;
};

const occurrenceOf = (row: OccurrenceRow) => ({
	id: row.id,
	schedule: row.schedule_id,
	operation: row.operation,
	scheduledFor: new Date(Number(row.scheduled_for)).toISOString(),
	recordedAt: new Date(Number(row.recorded_at)).toISOString(),
	status: row.status,
	...(row.skipped_at !== null
		? { skippedAt: new Date(Number(row.skipped_at)).toISOString() }
		: {}),
	source: row.source,
	jobId: row.job_id,
	jobStatus: row.job_status ?? null,
});

export class ScheduleStore {
	private readonly observed = new Map<string, number>();

	constructor(
		private readonly client: MigrationClient,
		private readonly definitions: readonly RegisteredSchedule[],
		private readonly environment: string,
		private readonly now: () => number,
		private readonly jobNow: () => number,
		private readonly only?: () => readonly string[],
	) {}

	list() {
		return this.definitions.map((definition) => ({
			id: definition.id,
			operation: definition.operation,
			overlap: definition.overlap ?? "skip",
			environment: this.environment,
			...this.describeCadence(definition),
		}));
	}

	private describeCadence(definition: RegisteredSchedule) {
		const cadence = cadenceFor(definition, this.environment);
		const overridden = Object.hasOwn(
			definition.environments ?? {},
			this.environment,
		);
		const next = cadence && nextSlot(cadence, this.now());
		return {
			cadence:
				cadence === false
					? false
					: cadence.cron === undefined
						? { everyMs: cadence.everyMs }
						: { cron: cadence.cron },
			overridden,
			nextSlot:
				typeof next === "number" && next <= 8.64e15
					? new Date(next).toISOString()
					: null,
		};
	}

	private definition(schedule: string) {
		const definition = this.definitions.find((entry) => entry.id === schedule);
		if (!definition)
			throw new Error(
				`Unknown schedule "${schedule}". Run telos schedules list for available IDs.`,
			);
		return definition;
	}

	async run(schedule: string) {
		const definition = this.definition(schedule);
		if (!cadenceFor(definition, this.environment))
			throw new Error(
				`Schedule "${schedule}" is disabled in "${this.environment}".`,
			);
		return (await this.record(definition, [this.now()], "manual"))[0];
	}

	async inspect(schedule?: string, limit = 100) {
		if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
			throw new Error("Occurrence limit must be between 1 and 1000.");
		const { rows } = await this.client.query<OccurrenceRow>(
			`select o.*, j.status as job_status from telos_schedule_occurrences o
			 left join telos_jobs j on j.id=o.job_id
			 where ($1::text is null or o.schedule_id=$1)
			 order by o.scheduled_for desc, o.id limit $2`,
			[schedule ?? null, limit],
		);
		if (rows.length === 0 && schedule !== undefined) this.definition(schedule);
		return rows.map(occurrenceOf);
	}

	async tick(): Promise<void> {
		const now = this.now();
		const local = this.only?.();
		for (const definition of this.definitions) {
			if (local && !local.includes(definition.operation)) continue;
			const cadence = cadenceFor(definition, this.environment);
			if (!cadence) continue;
			const at = currentSlot(cadence, now);
			if (at === undefined || this.observed.get(definition.id) === at) continue;
			await this.record(definition, [at], "tick");
			this.observed.set(definition.id, at);
		}
	}

	reset(): void {
		this.observed.clear();
	}

	async backfill(schedule: string, from: number, to: number, submit: boolean) {
		const definition = this.definition(schedule);
		const cadence = cadenceFor(definition, this.environment);
		if (!cadence) throw new Error(`Schedule "${schedule}" is disabled.`);
		const slots = backfillSlots(cadence, from, to, this.now());
		if (submit) return this.record(definition, slots, "backfill");
		const { rows } = await this.client.query<OccurrenceRow>(
			"select * from telos_schedule_occurrences where schedule_id=$1 and source <> 'manual' and scheduled_for >= $2 and scheduled_for < $3",
			[schedule, from, to],
		);
		const existing = new Map(
			rows.map((row) => [Number(row.scheduled_for), row.status]),
		);
		return slots.map((at) => ({
			id: occurrenceId(schedule, at),
			scheduledFor: new Date(at).toISOString(),
			status: existing.get(at) ?? "new",
		}));
	}

	private async record(
		definition: RegisteredSchedule,
		slots: readonly number[],
		source: Source,
	) {
		if (!slots.length) return [];
		const contract = endpointContract(definition.operation);
		if (!contract.background)
			throw new Error("Schedule command must enable background execution.");
		validateInvocation(contract, definition.input);
		const payload = JSON.stringify(definition.input ?? null);
		const now = this.now();
		const queuedAt = this.jobNow();
		return this.client.transaction(async (tx) => {
			// A row lock serializes overlap decisions across hosts. The occurrence and job commit together.
			await tx.query(
				`insert into telos_schedules (id) values ($1) on conflict do nothing`,
				[definition.id],
			);
			await tx.query(`select id from telos_schedules where id=$1 for update`, [
				definition.id,
			]);

			const occurrences = [];
			for (const at of slots) {
				const slotId = occurrenceId(definition.id, at);
				const id =
					source === "manual" ? `${slotId}:manual:${randomUUID()}` : slotId;
				const previous = (
					await tx.query<OccurrenceRow>(
						"select * from telos_schedule_occurrences where id=$1",
						[id],
					)
				).rows[0];
				if (
					previous &&
					(previous.status === "submitted" || source === "tick")
				) {
					occurrences.push(occurrenceOf(previous));
					continue;
				}
				const active =
					source !== "backfill" &&
					definition.overlap !== "queue" &&
					(
						await tx.query<{ id: string }>(
							"select id from telos_jobs where schedule_id=$1 and status in ('pending','running') limit 1",
							[definition.id],
						)
					).rows.length > 0;
				const jobId = active ? null : id;
				if (jobId) {
					await tx.query(
						`insert into telos_jobs
						(id, operation, input, fingerprint, max_attempts, available_at, created_at, updated_at, schedule_id, scheduled_for)
						values ($1,$2,$3::jsonb,$4,$5,$6,$6,$6,$7,$8)`,
						[
							jobId,
							contract.address,
							payload,
							contract.jobFingerprint ?? contract.fingerprint,
							contract.background?.maxAttempts ?? 5,
							queuedAt,
							definition.id,
							at,
						],
					);
				}
				const { rows } = await tx.query<OccurrenceRow>(
					`insert into telos_schedule_occurrences (id, schedule_id, operation, scheduled_for, recorded_at, status, source, job_id, skipped_at)
					 values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
					 on conflict (id) do update set operation=excluded.operation, recorded_at=excluded.recorded_at,
					 status=excluded.status, source=excluded.source, job_id=excluded.job_id returning *`,
					[
						id,
						definition.id,
						contract.address,
						at,
						now,
						active ? "skipped_overlap" : "submitted",
						source,
						jobId,
						active ? now : null,
					],
				);
				const row = rows[0];
				if (!row)
					throw new Error(`Could not record schedule occurrence "${id}".`);
				occurrences.push(occurrenceOf(row));
			}
			return occurrences;
		});
	}
}
