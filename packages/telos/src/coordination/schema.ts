export const COORDINATION_DATABASE = "TelosCoordination";
export const COORDINATION_MIGRATION = "0000_coordination.sql";

export const COORDINATION_SQL = `
create table if not exists telos_rate_limits (
	namespace text not null,
	tenant text not null,
	key text not null,
	used integer not null default 0,
	expires_at timestamptz not null default '-infinity',
	primary key (namespace, tenant, key)
);

create table if not exists telos_locks (
	namespace text not null,
	tenant text not null,
	key text not null,
	owner uuid,
	fence bigint not null default 0,
	expires_at timestamptz not null default '-infinity',
	primary key (namespace, tenant, key)
);
`;
