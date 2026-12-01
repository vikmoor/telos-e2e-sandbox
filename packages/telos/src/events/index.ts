import { assertWritable } from "../internal/runtime/effects.ts";
import { resolveResource } from "../internal/runtime/index.ts";
import { runtimeSpan } from "../trace/index.ts";

export const EVENTS_RESOURCE = "telos.events";
export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_MAX_ATTEMPTS = 5;

export type EventReceipt = { readonly id: string; readonly topic: string };

export type Delivery<T> = {
	readonly id: string;
	readonly eventId: string;
	readonly topic: string;
	readonly subscription: string;
	readonly payload: T;
	readonly publishedAt: number;
	readonly attempt: number;
};

export type Topic<T> = {
	readonly kind: "topic";
	readonly name: string;
	readonly database: string;
	readonly retentionDays: number;
	readonly publish: (payload: T) => Promise<EventReceipt>;
};

export type Subscription<T = never> = {
	readonly kind: "subscription";
	readonly name: string;
	readonly topic: Topic<T>;
	readonly maxAttempts: number;
	readonly handle: (delivery: Delivery<T>) => unknown;
};

export interface EventPublisher {
	publish(topic: Topic<never>, payload: unknown): Promise<EventReceipt>;
}

export function topic<T>(
	name: string,
	options: {
		readonly database: { readonly kind: "database"; readonly name: string };
		readonly retentionDays?: number;
	},
): Topic<T> {
	const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
	if (
		!Number.isSafeInteger(retentionDays) ||
		retentionDays < 1 ||
		retentionDays > 365000
	)
		throw new Error("retentionDays must be an integer between 1 and 365000.");
	const declaration: Topic<T> = {
		kind: "topic",
		name,
		database: options.database.name,
		retentionDays,
		async publish(payload) {
			assertWritable("publish events");
			return runtimeSpan("publish", name, () =>
				resolveResource<EventPublisher>(EVENTS_RESOURCE).publish(
					declaration,
					payload,
				),
			);
		},
	};
	return Object.freeze(declaration);
}

export function subscription<T>(
	name: string,
	options: {
		readonly topic: Topic<T>;
		readonly maxAttempts?: number;
	},
	handle: (delivery: Delivery<NoInfer<T>>) => unknown,
): Subscription<T> {
	const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
	if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100)
		throw new Error("maxAttempts must be an integer between 1 and 100.");
	return Object.freeze({
		kind: "subscription",
		name,
		topic: options.topic,
		maxAttempts,
		handle,
	});
}
