/** Framework-owned database, provisioned only when background commands exist. */
export const JOBS_DATABASE = "TelosJobs";
export const JOBS_SQL = `
create table if not exists telos_jobs (
 id text primary key,
 operation text not null,
 input jsonb not null,
 submission_key text,
 fingerprint text not null,
 status text not null default 'pending',
 attempts integer not null default 0,
 max_attempts integer not null,
 available_at bigint not null,
 lease_until bigint,
 lease_token text,
 created_at bigint not null,
 updated_at bigint not null,
 result jsonb,
 error jsonb,
 unique (operation, submission_key)
);
create index if not exists telos_jobs_ready on telos_jobs(status, available_at);
`;

export const SCHEDULES_SQL = `
alter table telos_jobs add column if not exists schedule_id text;
alter table telos_jobs add column if not exists scheduled_for bigint;
create index if not exists telos_jobs_schedule_active
 on telos_jobs(schedule_id, scheduled_for) where status in ('running', 'pending');
create table if not exists telos_schedules (id text primary key);
create table if not exists telos_schedule_occurrences (
 id text primary key,
 schedule_id text not null,
 operation text not null,
 scheduled_for bigint not null,
 recorded_at bigint not null,
 skipped_at bigint,
 status text not null,
 source text not null,
 job_id text
);
create index if not exists telos_schedule_occurrences_latest
 on telos_schedule_occurrences(schedule_id, scheduled_for desc);
`;

export const TRACE_SQL =
	"alter table telos_jobs add column if not exists traceparent text;";
