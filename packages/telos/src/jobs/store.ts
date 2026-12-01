import { randomUUID } from "node:crypto";
import type { ApiContract } from "../api/index.ts";
import { ApiError } from "../api/index.ts";
import type { MigrationClient } from "../internal/host/migrate.ts";
import { endpointContract, logger } from "../internal/runtime/index.ts";
import {
	assertSubmissionKey,
	captureInvocation,
	executeJob,
} from "../internal/runtime/invoke.ts";
import { canonicalJson } from "../internal/wire/index.ts";
import type { RegisteredSchedule } from "../schedules/index.ts";
import { ScheduleStore } from "../schedules/store.ts";
import {
	continueTrace,
	recordQueueDelay,
	runtimeSpan,
	traceparent,
} from "../trace/index.ts";
import {
	type EnqueueOptions,
	type Job,
	type JobReceipt,
	type JobStatus,
	jobContext,
} from "./index.ts";
import { JOBS_SQL, SCHEDULES_SQL, TRACE_SQL } from "./schema.ts";

type Row = {
	available_at: number | string;
	lease_until: number | string | null;
	id: string;
	operation: string;
	input: unknown;
	traceparent?: string | undefined;
	fingerprint: string;
	status: JobStatus;
	attempts: number;
	max_attempts: number;
	created_at: string | number;
	updated_at: string | number;
	lease_token: string;
	schedule_id?: string | null;
	scheduled_for?: string | number | null;
	result: unknown;
	error: Job["error"];
};
export type InternalJobHandlers = Readonly<
	Record<
		string,
		{
			readonly fingerprint: string;
			readonly run: (
				id: string,
				attempt: number,
				maxAttempts: number,
			) => Promise<void>;
		}
	>
>;

const LEASE_MS = 120_000;
const jobFingerprintOf = (contract: ApiContract): string =>
	contract.jobFingerprint ?? contract.fingerprint;
const scheduleMetadata = (row: Row) =>
	row.schedule_id && row.scheduled_for != null
		? {
				schedule: row.schedule_id,
				scheduledFor: new Date(Number(row.scheduled_for)).toISOString(),
			}
		: {};
// Earlier queued jobs and any running job block a new claim for the same schedule.
const scheduleBlocked = `exists (
	select 1 from telos_jobs earlier where earlier.schedule_id=j.schedule_id
	and earlier.id <> j.id and (earlier.status='running' or
		(earlier.status='pending' and (earlier.scheduled_for, earlier.id) < (j.scheduled_for, j.id)))
)`;
const jobOf = (row: Row): Job => ({
	id: row.id,
	...scheduleMetadata(row),
	operation: row.operation,
	input: row.input,
	...(row.traceparent ? { traceparent: row.traceparent } : {}),
	status: row.status,
	attempts: row.attempts,
	createdAt: Number(row.created_at),
	updatedAt: Number(row.updated_at),
	...(row.status === "succeeded" ? { result: row.result } : {}),
	...(row.error ? { error: row.error } : {}),
});

/** Durable PostgreSQL queue. Claims and completions are fenced by a unique lease token. */
export class JobStore {
	readonly schedules: ScheduleStore;
	constructor(
		private readonly client: MigrationClient,
		private readonly now: () => number = Date.now,
		/** The operations this worker may run. A runtime of a split application runs only its own; unset, any. */
		private readonly only?: () => readonly string[],
		schedules: {
			definitions?: readonly RegisteredSchedule[];
			environment?: string;
			now?: () => number;
		} = {},
		private readonly internal: InternalJobHandlers = {},
	) {
		this.schedules = new ScheduleStore(
			client,
			schedules.definitions ?? [],
			schedules.environment ?? "local",
			schedules.now ?? now,
			now,
			only,
		);
	}
	/**
	 * Set by the host: moves jobs that committed through a database outbox into
	 * this queue. Runs before every drain so a job survives a crash between its
	 * commit and its delivery.
	 */
	relay?: () => Promise<unknown>;
	async initialize(): Promise<void> {
		await this.client.exec(JOBS_SQL + SCHEDULES_SQL + TRACE_SQL);
	}
	/**
	 * Take jobs from a database outbox. The entry ID is the job ID, so delivering
	 * the same entry again changes nothing. A submission key that already names a
	 * job keeps that job; a mismatch cannot be reported to the caller, whose
	 * transaction has committed, so it is logged.
	 */
	async accept(
		entries: readonly {
			readonly id: string;
			readonly operation: string;
			readonly input: unknown;
			traceparent?: string | undefined;
			readonly submissionKey: string | null;
			readonly fingerprint: string;
			readonly maxAttempts: number;
		}[],
	): Promise<void> {
		for (const entry of entries) {
			const inserted = await this.client.query<{ id: string }>(
				`insert into telos_jobs
   (id, operation, input, submission_key, fingerprint, max_attempts, available_at, created_at, updated_at,traceparent)
   values ($1,$2,$3::jsonb,$4,$5,$6,$7,$7,$7,$8)
   on conflict do nothing returning id`,
				[
					entry.id,
					entry.operation,
					JSON.stringify(entry.input ?? null),
					entry.submissionKey,
					entry.fingerprint,
					entry.maxAttempts,
					this.now(),
					entry.traceparent ?? null,
				],
			);
			if (inserted.rows.length > 0 || entry.submissionKey === null) continue;
			const existing = (
				await this.client.query<Row>(
					"select * from telos_jobs where operation=$1 and submission_key=$2",
					[entry.operation, entry.submissionKey],
				)
			).rows[0];
			if (
				existing &&
				existing.id !== entry.id &&
				(canonicalJson(existing.input) !== canonicalJson(entry.input ?? null) ||
					existing.fingerprint !== entry.fingerprint)
			)
				logger.error(
					{
						operation: entry.operation,
						key: entry.submissionKey,
						jobId: existing.id,
					},
					"a job committed with a submission key that already identifies a different request; the earlier job was kept",
				);
		}
	}
	async enqueue(
		contract: ApiContract,
		input: unknown,
		options: EnqueueOptions = {},
	): Promise<JobReceipt> {
		if (!contract.background)
			throw new Error("Background execution is not enabled.");
		assertSubmissionKey(options.key);
		const id = randomUUID();
		const payload = input ?? null;
		const fingerprint = jobFingerprintOf(contract);
		const result = await this.client.query<Row>(
			`insert into telos_jobs
   (id, operation, input, submission_key, fingerprint, max_attempts, available_at, created_at, updated_at,traceparent)
   values ($1,$2,$3::jsonb,$4,$5,$6,$7,$7,$7,$8)
   on conflict (operation, submission_key) do nothing returning *`,
			[
				id,
				contract.address,
				JSON.stringify(payload),
				options.key ?? null,
				fingerprint,
				contract.background.maxAttempts ?? 5,
				this.now(),
				traceparent() ?? null,
			],
		);
		let row = result.rows[0];
		if (!row) {
			row = (
				await this.client.query<Row>(
					"select * from telos_jobs where operation=$1 and submission_key=$2",
					[contract.address, options.key],
				)
			).rows[0];
			if (
				!row ||
				canonicalJson(row.input) !== canonicalJson(payload) ||
				row.fingerprint !== fingerprint
			)
				throw new ApiError(
					"conflict",
					"Submission key already identifies a different request or contract.",
				);
		}
		return { id: row.id, operation: row.operation };
	}
	async inspect(id: string): Promise<Job | null> {
		const row = (
			await this.client.query<Row>("select * from telos_jobs where id=$1", [id])
		).rows[0];
		return row ? jobOf(row) : null;
	}
	async inspectTiming(id: string, operation: string) {
		const {
			rows: [row],
		} = await this.client.query<{
			status: JobStatus;
			available_at: number | string;
			attempts: number;
			max_attempts: number;
			lease_until: number | string | null;
			error: Job["error"];
		}>(
			"select status, available_at, lease_until, attempts, max_attempts, error from telos_jobs where id=$1 and operation=$2",
			[id, operation],
		);
		return (
			row && {
				status: row.status,
				checkedAt: this.now(),
				attempts: row.attempts,
				maxAttempts: row.max_attempts,
				availableAt: Number(row.available_at),
				leaseUntil: row.lease_until === null ? null : Number(row.lease_until),
				error: row.error,
			}
		);
	}
	async list(status?: JobStatus, limit = 100): Promise<readonly Job[]> {
		if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
			throw new Error("Job limit must be between 1 and 1000.");
		const result = await this.client.query<Row>(
			"select * from telos_jobs where ($1::text is null or status=$1) order by created_at desc, id limit $2",
			[status ?? null, limit],
		);
		return result.rows.map(jobOf);
	}
	async retry(id: string): Promise<Job> {
		const row = (
			await this.client.query<Row>(
				`update telos_jobs set status='pending', attempts=0, error=null,
   available_at=$2, updated_at=$2, lease_token=null, lease_until=null where id=$1 and status='failed' and operation not like 'telos.email.%' returning *`,
				[id, this.now()],
			)
		).rows[0];
		if (!row)
			throw new ApiError(
				"conflict",
				"Only an existing failed command job can be retried. Inspect email with telos mail inspect.",
			);
		return jobOf(row);
	}
	async prune(before: number): Promise<number> {
		if (!Number.isFinite(before) || before > this.now())
			throw new Error("Prune cutoff must be a past timestamp.");
		const rows = await this.client.query<{ id: string }>(
			"delete from telos_jobs where status in ('succeeded','failed') and updated_at < $1 returning id",
			[before],
		);
		return rows.rows.length;
	}
	async reset(): Promise<void> {
		await this.client.exec(
			"truncate telos_jobs, telos_schedule_occurrences, telos_schedules",
		);
		this.schedules.reset();
	}
	private async claim(
		ignoreDelay: boolean,
	): Promise<{ row: Row; queueDelayMs: number } | undefined> {
		const now = this.now();
		// A worker that repeatedly crashes must eventually exhaust the retry budget too.
		await this.client.query(
			`update telos_jobs set status='failed', updated_at=$1,
   error='{"code":"lease_expired","message":"Worker lease expired after the last attempt"}'::jsonb,
   lease_token=null, lease_until=null where status='running' and lease_until <= $1 and attempts >= max_attempts`,
			[now],
		);
		return this.client.transaction(async (tx) => {
			const row = (
				await tx.query<Row>(
					`select j.* from telos_jobs j where j.attempts < j.max_attempts and
    ((j.status='pending' and (j.available_at <= $1 or $2)) or (j.status='running' and j.lease_until <= $1))
    and ($3::text[] is null or j.operation = any($3::text[]))
    and (j.schedule_id is null or j.status='running' or not ${scheduleBlocked})
    order by j.available_at, j.id for update of j skip locked limit 1`,
					[
						now,
						ignoreDelay,
						this.only ? [...this.only(), ...Object.keys(this.internal)] : null,
					],
				)
			).rows[0];
			if (!row) return undefined;
			if (row.schedule_id && row.status === "pending") {
				// Backfill can insert an earlier occurrence after the first select.
				await tx.query(
					"select id from telos_schedules where id=$1 for update",
					[row.schedule_id],
				);
				const { rows } = await tx.query<{ blocked: boolean }>(
					`select ${scheduleBlocked} as blocked from telos_jobs j where j.id=$1`,
					[row.id],
				);
				if (rows[0]?.blocked) return undefined;
			}
			const claimedAt = this.now();
			const claimed = (
				await tx.query<Row>(
					`update telos_jobs set status='running', attempts=attempts+1,
    lease_until=$2, lease_token=$3, updated_at=$4 where id=$1 returning *`,
					[row.id, claimedAt + LEASE_MS, randomUUID(), claimedAt],
				)
			).rows[0];
			const eligibleAt =
				row.status === "running" ? row.lease_until : row.available_at;
			return (
				claimed && {
					row: claimed,
					queueDelayMs: Math.max(0, claimedAt - Number(eligibleAt)),
				}
			);
		});
	}
	/** Process ready jobs. Tests may include delayed retries explicitly, without sleeping. */
	async drain(
		options: {
			maxJobs?: number;
			includeDelayed?: boolean;
			budgetMs?: number;
			tickSchedules?: boolean;
		} = {},
	): Promise<number> {
		const max = options.maxJobs ?? 100;
		if (!Number.isInteger(max) || max < 1 || max > 10000)
			throw new Error("maxJobs must be between 1 and 10000.");
		if (options.tickSchedules !== false) await this.schedules.tick();
		await this.relay?.();
		const started = Date.now();
		let count = 0;
		while (
			count < max &&
			Date.now() - started < (options.budgetMs ?? Number.POSITIVE_INFINITY)
		) {
			const claim = await this.claim(options.includeDelayed ?? false);
			if (!claim) break;
			count++;
			await this.run(claim.row, claim.queueDelayMs);
		}
		return count;
	}
	private async run(row: Row, queueDelayMs: number): Promise<void> {
		recordQueueDelay("job", row.operation, queueDelayMs);
		const heartbeat = setInterval(() => {
			void this.client
				.query(
					"update telos_jobs set lease_until=$3 where id=$1 and lease_token=$2 and status='running'",
					[row.id, row.lease_token, this.now() + LEASE_MS],
				)
				.catch((error) =>
					logger.error({ err: error, jobId: row.id }, "job heartbeat failed"),
				);
		}, LEASE_MS / 3);
		heartbeat.unref();
		try {
			const result = await continueTrace(row.traceparent, () =>
				runtimeSpan(
					"job.attempt",
					row.operation,
					() =>
						jobContext.run(
							{
								id: row.id,
								operation: row.operation,
								attempt: row.attempts,
								...scheduleMetadata(row),
							},
							() =>
								captureInvocation(async () => {
									const internal = Object.hasOwn(this.internal, row.operation)
										? this.internal[row.operation]
										: undefined;
									if (internal?.fingerprint === row.fingerprint)
										return internal.run(row.id, row.attempts, row.max_attempts);
									let contract: ApiContract;
									try {
										contract = endpointContract(row.operation);
									} catch {
										throw new ApiError(
											"contract_changed",
											"Operation no longer exists; inspect this job before resubmitting.",
											{ status: 409 },
										);
									}
									if (
										!contract.background ||
										jobFingerprintOf(contract) !== row.fingerprint
									)
										throw new ApiError(
											"contract_changed",
											"Operation contract changed; inspect this job before resubmitting.",
											{ status: 409 },
										);
									return executeJob(
										contract,
										contract.request ? row.input : undefined,
									);
								}),
						),
					{ jobId: row.id, attempt: row.attempts, queueDelayMs },
					(r) => (r.ok ? "ok" : r.kind),
				),
			);
			const retry =
				!result.ok &&
				result.kind === "failed" &&
				row.attempts < row.max_attempts;
			const status = result.ok ? "succeeded" : retry ? "pending" : "failed";
			await this.client.query(
				`update telos_jobs set status=$3, result=$4::jsonb, error=$5::jsonb,
    available_at=$6, updated_at=$7, lease_token=null, lease_until=null where id=$1 and lease_token=$2 and status='running'`,
				[
					row.id,
					row.lease_token,
					status,
					result.ok ? JSON.stringify(result.value ?? null) : null,
					result.ok ? null : JSON.stringify(result.error),
					this.now() + Math.min(60_000, 1000 * 2 ** (row.attempts - 1)),
					this.now(),
				],
			);
			logger.info(
				{
					jobId: row.id,
					operation: row.operation,
					attempt: row.attempts,
					status,
				},
				"job executed",
			);
		} finally {
			clearInterval(heartbeat);
		}
	}
	/** Poll schedules independently so a long command does not pause the schedule clock. */
	start(): () => Promise<void> {
		const startPolling = (
			work: () => Promise<unknown>,
			message: string,
			delay: number,
		) => {
			let stopped = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let active: Promise<unknown>;
			const poll = () => {
				active = work()
					.catch((error) => logger.error({ err: error }, message))
					.finally(() => {
						if (!stopped) {
							timer = setTimeout(poll, delay);
							timer.unref();
						}
					});
			};
			poll();
			return async () => {
				stopped = true;
				if (timer) clearTimeout(timer);
				await active;
			};
		};
		const stopSchedules = startPolling(
			() => this.schedules.tick(),
			"schedule tick failed",
			1000,
		);
		const stopJobs = startPolling(
			() => this.drain({ maxJobs: 10, tickSchedules: false }),
			"job worker failed",
			250,
		);
		return async () => {
			await Promise.all([stopSchedules(), stopJobs()]);
		};
	}
}
