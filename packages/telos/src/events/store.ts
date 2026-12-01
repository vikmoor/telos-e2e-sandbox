import { randomUUID } from "node:crypto";
import {
	and,
	asc,
	count,
	desc,
	eq,
	exists,
	inArray,
	lte,
	notExists,
	or,
} from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { databaseResourceKey } from "../database/index.ts";
import {
	EVENT_OUTBOX_OPERATION,
	outboxEntries,
	relayOutbox,
} from "../database/outbox.ts";
import { logger, resolveResource } from "../internal/runtime/index.ts";
import { currentUnitOfWork } from "../internal/runtime/transaction.ts";
import { validateWire, type WireSchema } from "../internal/wire/index.ts";
import {
	continueTrace,
	recordQueueDelay,
	runtimeSpan,
	traceparent,
} from "../trace/index.ts";
import type { Delivery, EventPublisher, Subscription, Topic } from "./index.ts";
import { deliveryRecords, eventRecords } from "./schema.ts";

type Database = PgDatabase<PgQueryResultHKT>;
export type TopicRegistration = {
	readonly name: string;
	readonly database: string;
	readonly retentionDays: number;
	readonly payload: WireSchema;
};
export type SubscriptionRegistration = {
	readonly name: string;
	readonly topic: string;
	readonly maxAttempts: number;
};
export type EventManifest = {
	readonly topics?: readonly TopicRegistration[];
	readonly subscriptions?: readonly SubscriptionRegistration[];
};
type EventRow = typeof eventRecords.$inferSelect;
type DeliveryRow = typeof deliveryRecords.$inferSelect;
type Publication = {
	readonly event: EventRow;
	readonly deliveries: readonly (typeof deliveryRecords.$inferInsert)[];
};

const DAY = 86_400_000;
// A worker that disappears gives up its claim. Fencing prevents its late result
// from overwriting a newer claim. Consumers should deduplicate using delivery.id.
const LEASE_MS = 60_000;

export class EventStore implements EventPublisher {
	private readonly topics: ReadonlyMap<string, TopicRegistration>;
	private readonly subscriptions: ReadonlyMap<string, SubscriptionRegistration>;
	private readonly databases: readonly string[];

	constructor(
		manifest: EventManifest & {
			readonly databases: readonly {
				readonly name: string;
				readonly events?: true;
			}[];
		},
		private readonly handlers: Readonly<Record<string, Subscription>>,
		private readonly now: () => number = Date.now,
	) {
		this.topics = new Map(manifest.topics?.map((topic) => [topic.name, topic]));
		this.subscriptions = new Map(
			manifest.subscriptions?.map((sub) => [sub.name, sub]),
		);
		this.databases = manifest.databases
			.filter((database) => database.events)
			.map(({ name }) => name);
	}

	private db(name: string): Database {
		return resolveResource(databaseResourceKey(name));
	}

	async publish(topic: Topic<never>, payload: unknown) {
		const registration = this.topics.get(topic.name);
		if (!registration || registration.database !== topic.database)
			throw new Error(`Topic "${topic.name}" is not registered.`);
		const frame = currentUnitOfWork();
		const tx = frame?.transactions.get(
			databaseResourceKey(registration.database),
		) as Database | undefined;
		if (!tx || frame?.activeSavepoint)
			throw new Error(
				`Publish "${topic.name}" inside an active unitOfWork on "${registration.database}" and await any active savepoint.`,
			);
		const value: unknown = JSON.parse(JSON.stringify(payload));
		const issues = validateWire(registration.payload, value);
		if (issues.length)
			throw new Error(
				`Invalid payload for "${topic.name}": ${issues.map((issue) => `${issue.path} ${issue.message}`).join(", ")}`,
			);

		const id = randomUUID();
		const publishedAt = this.now();
		const publication: Publication = {
			event: {
				id,
				topic: topic.name,
				payload: { value, traceparent: traceparent() },
				publishedAt,
				expiresAt: publishedAt + registration.retentionDays * DAY,
			},
			deliveries: [...this.subscriptions.values()]
				.filter((sub) => sub.topic === topic.name)
				.map((sub) => this.newDelivery(id, sub, publishedAt)),
		};
		await tx.insert(outboxEntries).values({
			id,
			operation: EVENT_OUTBOX_OPERATION,
			input: { value: publication },
			fingerprint: EVENT_OUTBOX_OPERATION,
			maxAttempts: 1,
			createdAt: publishedAt,
		});
		return { id, topic: topic.name };
	}

	private newDelivery(
		eventId: string,
		target: SubscriptionRegistration,
		now: number,
	) {
		return {
			id: randomUUID(),
			eventId,
			subscription: target.name,
			status: "pending" as const,
			attempts: 0,
			maxAttempts: target.maxAttempts,
			availableAt: now,
		};
	}

	private relay(db: Database) {
		return relayOutbox(
			db,
			async (entries, tx) => {
				const publications = entries.map(
					(entry) => entry.input.value as Publication,
				);
				await tx
					.insert(eventRecords)
					.values(publications.map(({ event }) => event));
				const deliveries = publications.flatMap(({ deliveries }) => deliveries);
				if (deliveries.length)
					await tx.insert(deliveryRecords).values(deliveries);
			},
			eq(outboxEntries.operation, EVENT_OUTBOX_OPERATION),
		);
	}

	async list({
		topic,
		failed,
		limit = 100,
	}: {
		topic?: string;
		failed?: boolean;
		limit?: number;
	} = {}) {
		if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
			throw new Error("Event limit must be between 1 and 1000.");
		const events = [];
		for (const name of this.databases) {
			const db = this.db(name);
			await this.relay(db);
			const failures = failed
				? exists(
						db
							.select({ id: deliveryRecords.id })
							.from(deliveryRecords)
							.where(
								and(
									eq(deliveryRecords.eventId, eventRecords.id),
									eq(deliveryRecords.status, "failed"),
								),
							),
					)
				: undefined;
			events.push(
				...(await db
					.select({
						id: eventRecords.id,
						topic: eventRecords.topic,
						publishedAt: eventRecords.publishedAt,
						expiresAt: eventRecords.expiresAt,
					})
					.from(eventRecords)
					.where(
						and(topic ? eq(eventRecords.topic, topic) : undefined, failures),
					)
					.orderBy(desc(eventRecords.publishedAt), asc(eventRecords.id))
					.limit(limit)),
			);
		}
		return events
			.sort((a, b) => b.publishedAt - a.publishedAt || a.id.localeCompare(b.id))
			.slice(0, limit);
	}

	async inspect(id: string, subscription?: string) {
		for (const name of this.databases) {
			const db = this.db(name);
			await this.relay(db);
			const rows = await db
				.select({ event: eventRecords, delivery: deliveryRecords })
				.from(eventRecords)
				.leftJoin(deliveryRecords, eq(deliveryRecords.eventId, eventRecords.id))
				.where(eq(eventRecords.id, id))
				.orderBy(asc(deliveryRecords.id));
			const event = rows[0]?.event;
			if (event)
				return {
					...event,
					traceparent: event.payload.traceparent,
					payload: event.payload.value,
					deliveries: rows.flatMap(({ delivery }) =>
						delivery &&
						(subscription === undefined ||
							delivery.subscription === subscription)
							? [this.describeDelivery(delivery, event.topic, name)]
							: [],
					),
				};
		}
		throw new Error(`Event "${id}" was not found.`);
	}

	private handlerStatus(subscription: string, topic: string, database: string) {
		if (
			this.subscriptions.get(subscription)?.topic !== topic ||
			this.topics.get(topic)?.database !== database
		)
			return "stranded";
		return Object.hasOwn(this.handlers, subscription) ? "local" : "remote";
	}

	private describeDelivery(
		delivery: DeliveryRow,
		topic: string,
		database: string,
	) {
		const handler = this.handlerStatus(delivery.subscription, topic, database);
		return {
			...delivery,
			handler,
			nextAttemptAt:
				handler !== "stranded" && delivery.status === "pending"
					? delivery.availableAt
					: null,
			recoverAfter: delivery.status === "running" ? delivery.availableAt : null,
			lastError: delivery.error,
		};
	}

	async deliveries(subscription?: string, limit = 100) {
		if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
			throw new Error("Delivery limit must be between 1 and 1000.");
		const results = [];
		for (const name of this.databases) {
			const db = this.db(name);
			await this.relay(db);
			const rows = await db
				.select({ delivery: deliveryRecords, topic: eventRecords.topic })
				.from(deliveryRecords)
				.innerJoin(eventRecords, eq(deliveryRecords.eventId, eventRecords.id))
				.where(
					and(
						inArray(deliveryRecords.status, ["pending", "running", "failed"]),
						subscription === undefined
							? undefined
							: eq(deliveryRecords.subscription, subscription),
					),
				)
				.orderBy(asc(deliveryRecords.availableAt), asc(deliveryRecords.id))
				.limit(limit);
			results.push(
				...rows.map(({ delivery, topic }) => ({
					topic,
					...this.describeDelivery(delivery, topic, name),
				})),
			);
		}
		return results
			.sort((a, b) => a.availableAt - b.availableAt || a.id.localeCompare(b.id))
			.slice(0, limit);
	}

	async summary(subscription?: string) {
		const queues = [];
		for (const name of this.databases) {
			const db = this.db(name);
			await this.relay(db);
			const rows = await db
				.select({
					subscription: deliveryRecords.subscription,
					topic: eventRecords.topic,
					status: deliveryRecords.status,
					count: count(),
				})
				.from(deliveryRecords)
				.innerJoin(eventRecords, eq(deliveryRecords.eventId, eventRecords.id))
				.where(
					and(
						inArray(deliveryRecords.status, ["pending", "running", "failed"]),
						subscription === undefined
							? undefined
							: eq(deliveryRecords.subscription, subscription),
					),
				)
				.groupBy(
					deliveryRecords.subscription,
					eventRecords.topic,
					deliveryRecords.status,
				)
				.orderBy(
					asc(deliveryRecords.subscription),
					asc(eventRecords.topic),
					asc(deliveryRecords.status),
				);
			queues.push(
				...rows.map((row) => ({
					...row,
					handler: this.handlerStatus(row.subscription, row.topic, name),
				})),
			);
		}
		return queues;
	}

	async drainReport(subscription?: string, summary = true) {
		const handlers = Object.keys(this.handlers)
			.filter((name) => subscription === undefined || subscription === name)
			.sort();
		if (subscription !== undefined && handlers.length === 0)
			throw new Error(
				`No handler for "${subscription}" on this runtime. Use telos events deliveries to inspect outstanding work.`,
			);
		return {
			processed: await this.drain({ subscription }),
			handlers,
			...(summary ? { queues: await this.summary(subscription) } : {}),
		};
	}

	async replay(eventId: string, subscription: string) {
		const target = this.subscriptions.get(subscription);
		const topic = target && this.topics.get(target.topic);
		if (!target || !topic)
			throw new Error(`Unknown subscription "${subscription}".`);
		const db = this.db(topic.database);
		await this.relay(db);
		return db.transaction(async (tx) => {
			const [event] = await tx
				.select()
				.from(eventRecords)
				.where(
					and(eq(eventRecords.id, eventId), eq(eventRecords.topic, topic.name)),
				)
				.for("update");
			if (!event)
				throw new Error(
					`Event "${eventId}" is unavailable for "${subscription}".`,
				);
			const [delivery] = await tx
				.insert(deliveryRecords)
				.values(this.newDelivery(eventId, target, this.now()))
				.returning();
			return delivery;
		});
	}

	async resolveDelivery(
		id: string,
		action: "retry" | "discard",
		subscription?: string,
	) {
		const target =
			subscription === undefined
				? undefined
				: this.subscriptions.get(subscription);
		if (action === "retry" && subscription !== undefined && !target)
			throw new Error(
				`Subscription "${subscription}" has no registered handler. Restore it or discard its stranded delivery.`,
			);
		for (const name of this.databases) {
			if (
				action === "retry" &&
				target &&
				this.topics.get(target.topic)?.database !== name
			)
				continue;
			const db = this.db(name);
			await this.relay(db);
			const eligible =
				action === "retry"
					? eq(deliveryRecords.status, "failed")
					: or(
							inArray(deliveryRecords.status, ["failed", "pending"]),
							and(
								eq(deliveryRecords.status, "running"),
								lte(deliveryRecords.availableAt, this.now()),
							),
						);
			const [delivery] = await db
				.update(deliveryRecords)
				.set(
					action === "retry"
						? {
								status: "pending",
								attempts: 0,
								availableAt: this.now(),
							}
						: { status: "discarded", lease: null },
				)
				.where(
					and(
						eq(deliveryRecords.id, id),
						eligible,
						subscription === undefined
							? undefined
							: eq(deliveryRecords.subscription, subscription),
						action === "retry" && target
							? exists(
									db
										.select({ id: eventRecords.id })
										.from(eventRecords)
										.where(
											and(
												eq(eventRecords.id, deliveryRecords.eventId),
												eq(eventRecords.topic, target.topic),
											),
										),
								)
							: undefined,
					),
				)
				.returning();
			if (delivery) return delivery;
		}
		throw new Error(`Delivery "${id}" is unavailable for ${action}.`);
	}

	async prune(): Promise<number> {
		let count = 0;
		for (const name of this.databases) {
			const db = this.db(name);
			await this.relay(db);
			const unresolved = notExists(
				db
					.select({ id: deliveryRecords.id })
					.from(deliveryRecords)
					.where(
						and(
							eq(deliveryRecords.eventId, eventRecords.id),
							inArray(deliveryRecords.status, ["pending", "running", "failed"]),
						),
					),
			);
			for (;;) {
				const removed = await db.transaction(async (tx) => {
					const candidates = await tx
						.select({ id: eventRecords.id })
						.from(eventRecords)
						.where(and(lte(eventRecords.expiresAt, this.now()), unresolved))
						.limit(100)
						.for("update", { skipLocked: true });
					if (candidates.length === 0) return 0;
					// A concurrent replay can insert a delivery before we lock its parent.
					return (
						await tx
							.delete(eventRecords)
							.where(
								and(
									inArray(
										eventRecords.id,
										candidates.map(({ id }) => id),
									),
									unresolved,
								),
							)
							.returning({ id: eventRecords.id })
					).length;
				});
				count += removed;
				if (removed < 100) break;
			}
		}
		return count;
	}

	private async claim(
		db: Database,
		targets: readonly SubscriptionRegistration[],
	) {
		return db.transaction(async (tx) => {
			const now = this.now();
			const [next] = await tx
				.select({ delivery: deliveryRecords, event: eventRecords })
				.from(deliveryRecords)
				.innerJoin(eventRecords, eq(deliveryRecords.eventId, eventRecords.id))
				.where(
					and(
						or(
							...targets.map((target) =>
								and(
									eq(deliveryRecords.subscription, target.name),
									eq(eventRecords.topic, target.topic),
								),
							),
						),
						inArray(deliveryRecords.status, ["pending", "running"]),
						lte(deliveryRecords.availableAt, now),
					),
				)
				.orderBy(asc(deliveryRecords.availableAt), asc(deliveryRecords.id))
				.limit(1)
				.for("update", { of: deliveryRecords, skipLocked: true });
			if (!next) return undefined;
			const claimedAt = this.now();
			const lease = randomUUID();
			await tx
				.update(deliveryRecords)
				.set({ status: "running", availableAt: claimedAt + LEASE_MS, lease })
				.where(eq(deliveryRecords.id, next.delivery.id));
			return {
				...next,
				lease,
				queueDelayMs: Math.max(0, claimedAt - next.delivery.availableAt),
			};
		});
	}

	private async deliver(
		db: Database,
		event: EventRow,
		delivery: DeliveryRow,
		lease: string,
		queueDelayMs: number,
	) {
		recordQueueDelay("subscription", delivery.subscription, queueDelayMs);
		const handler = this.handlers[delivery.subscription];
		if (!handler)
			throw new Error(`Missing handler "${delivery.subscription}".`);
		const attempt = delivery.attempts + 1;
		let error: string | null = null;
		const matchesLease = and(
			eq(deliveryRecords.id, delivery.id),
			eq(deliveryRecords.lease, lease),
		);
		const heartbeat = setInterval(() => {
			void db
				.update(deliveryRecords)
				.set({ availableAt: this.now() + LEASE_MS })
				.where(matchesLease)
				.execute()
				.catch((error: unknown) => {
					logger.error(
						{ err: error, deliveryId: delivery.id },
						"Event heartbeat failed",
					);
				});
		}, LEASE_MS / 3);
		heartbeat.unref();
		try {
			const topic = this.topics.get(event.topic);
			if (topic && validateWire(topic.payload, event.payload.value).length)
				throw new Error(
					"The stored payload does not match the current topic contract.",
				);
			await continueTrace(event.payload.traceparent, () =>
				runtimeSpan(
					"subscription",
					delivery.subscription,
					async () => {
						const result = await handler.handle({
							id: delivery.id,
							eventId: event.id,
							topic: event.topic,
							subscription: delivery.subscription,
							payload: event.payload.value,
							publishedAt: event.publishedAt,
							attempt,
						} as Delivery<never>);
						if (
							typeof result === "object" &&
							result !== null &&
							"ok" in result &&
							result.ok === false
						)
							throw new Error("Subscription returned a failure outcome.");
					},
					{ eventId: event.id, attempt, queueDelayMs },
				),
			);
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			clearInterval(heartbeat);
		}
		await db
			.update(deliveryRecords)
			.set({
				status:
					error === null
						? "succeeded"
						: attempt >= delivery.maxAttempts
							? "failed"
							: "pending",
				attempts: attempt,
				lease: null,
				error,
				availableAt:
					this.now() +
					(error === null ? 0 : Math.min(60_000, 1000 * 2 ** (attempt - 1))),
			})
			.where(matchesLease);
	}

	async drain({
		maxDeliveries = 100,
		budgetMs = 20_000,
		subscription,
	}: {
		maxDeliveries?: number;
		budgetMs?: number;
		subscription?: string | undefined;
	} = {}) {
		const deadline = Date.now() + budgetMs;
		let processed = 0;
		const queues = [];
		for (const name of this.databases) {
			const db = this.db(name);
			await this.relay(db);
			const targets = [...this.subscriptions.values()].filter(
				(target) =>
					(subscription === undefined || subscription === target.name) &&
					Object.hasOwn(this.handlers, target.name) &&
					this.topics.get(target.topic)?.database === name,
			);
			if (targets.length) queues.push({ db, targets });
		}
		while (processed < maxDeliveries && Date.now() < deadline) {
			let found = false;
			for (const { db, targets } of queues) {
				if (processed >= maxDeliveries || Date.now() >= deadline) break;
				const entry = await this.claim(db, targets);
				if (!entry) continue;
				await this.deliver(
					db,
					entry.event,
					entry.delivery,
					entry.lease,
					entry.queueDelayMs,
				);
				processed++;
				found = true;
			}
			if (!found) break;
		}
		return processed;
	}

	start(): () => Promise<void> {
		let running: Promise<void> | undefined;
		let nextPrune = 0;
		const interval = setInterval(() => {
			running ??= (async () => {
				await this.drain();
				if (this.now() >= nextPrune) {
					await this.prune();
					nextPrune = this.now() + 60_000;
				}
			})()
				.catch((error: unknown) => {
					logger.error({ err: error }, "Event worker failed");
				})
				.finally(() => {
					running = undefined;
				});
		}, 1000);
		interval.unref();
		return async () => {
			clearInterval(interval);
			await running;
		};
	}
}
