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
