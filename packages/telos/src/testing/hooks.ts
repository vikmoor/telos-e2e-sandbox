import { afterAll, beforeAll, beforeEach } from "vitest";
import {
	beginStoryboardScenario,
	endStoryboardScenario,
} from "../internal/runtime/storyboard.ts";
import {
	createTestApp,
	createTestDatabase,
	type TestApp,
	type TestAppOptions,
	type TestDatabase,
} from "./index.ts";

function taskScenarioInfo(task?: {
	readonly name?: string;
	readonly suite?: { readonly name?: string; readonly suite?: unknown };
	readonly file?: { readonly name?: string };
}): { readonly file: string; readonly name: string } {
	const parts: string[] = [];
	let suite = task?.suite as
		| { readonly name?: string; readonly suite?: unknown }
		| undefined;
	while (suite?.name) {
		parts.unshift(suite.name);
		suite = suite.suite as
			| { readonly name?: string; readonly suite?: unknown }
			| undefined;
	}
	if (task?.name) parts.push(task.name);
	return {
		file: task?.file?.name ?? "unknown",
		name: parts.join(" › ") || "scenario",
	};
}

function lazy<T extends object>(current: () => T | undefined, what: string): T {
	return new Proxy({} as T, {
		get(_target, property) {
			const instance = current();
			if (!instance)
				throw new Error(
					`${what} is not booted yet; use it inside a test or hook.`,
				);
			const value = Reflect.get(instance, property, instance);
			return typeof value === "function" ? value.bind(instance) : value;
		},
	});
}

/**
 * Boot the application once for the current test file, reset it before
 * every test, and dispose it afterwards. Returns a handle that resolves to
 * the booted app, so `app.json(...)` and `app.clock` work directly in tests.
 */
export function useTestApp(options: TestAppOptions = {}): TestApp {
	let current: TestApp | undefined;
	beforeAll(async () => {
		current = await createTestApp(options);
	});
	beforeEach(async (context) => {
		await current?.reset();
		const info = taskScenarioInfo(context?.task);
		beginStoryboardScenario(info);
		context?.onTestFinished?.((finished) => {
			const state = finished.task.result?.state;
			endStoryboardScenario(
				state === "fail" ? "failed" : state === "pass" ? "passed" : "unknown",
			);
		});
	});
	afterAll(async () => {
		await current?.dispose();
		current = undefined;
	});
	return lazy(() => current, "Test app");
}

/** The same lifecycle for one database only: the fixture for repository and query tests. */
export function useTestDatabase(
	name: string,
	options: {
		readonly root?: string;
		readonly clock?: string | number | Date;
	} = {},
): TestDatabase {
	let current: TestDatabase | undefined;
	beforeAll(async () => {
		current = await createTestDatabase(name, options);
	});
	beforeEach(async (context) => {
		await current?.reset();
		const info = taskScenarioInfo(context?.task);
		beginStoryboardScenario(info);
		context?.onTestFinished?.((finished) => {
			const state = finished.task.result?.state;
			endStoryboardScenario(
				state === "fail" ? "failed" : state === "pass" ? "passed" : "unknown",
			);
		});
	});
	afterAll(async () => {
		await current?.dispose();
		current = undefined;
	});
	return lazy(() => current, "Test database");
}
