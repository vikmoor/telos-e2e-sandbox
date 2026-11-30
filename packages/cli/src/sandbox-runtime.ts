import { resolve } from "node:path";
import {
	buildSandboxDescriptor,
	generate,
	generateBehaviorTestFromTimeline,
	renderSandboxHtml,
	type SandboxDescriptor,
	type SandboxOperation,
	type SandboxPortEvent,
	type SandboxSnapshot,
	type SandboxStateEntry,
	type StoryboardStep,
} from "@telos/compiler";
import { TestClock } from "telos/clock";
import { type RunningApp, startApp } from "telos/internal/host";
import { captureInvocation, enqueue, execute } from "telos/internal/invoke";
import { endpointContract, logger } from "telos/internal/runtime";
import {
	beginStoryboardScenario,
	enableStoryboardInMemory,
	endStoryboardScenario,
	resetStoryboardBuffer,
	storyboardSnapshot,
} from "telos/internal/storyboard";

export type SandboxActionResponse = {
	readonly ok: boolean;
	readonly kind?: string;
	readonly value?: unknown;
	readonly error?: {
		readonly code: string;
		readonly message: string;
		readonly details?: unknown;
	};
	readonly drained?: number;
	readonly steps: readonly StoryboardStep[];
	readonly snapshot: SandboxSnapshot;
};

export type SandboxRuntime = {
	readonly descriptor: SandboxDescriptor;
	snapshot(): Promise<SandboxSnapshot>;
	invoke(address: string, input?: unknown): Promise<SandboxActionResponse>;
	enqueue(
		address: string,
		input?: unknown,
		key?: string,
	): Promise<SandboxActionResponse>;
	drainJobs(): Promise<SandboxActionResponse>;
	advanceClock(duration: string): Promise<SandboxSnapshot>;
	setClock(iso: string): Promise<SandboxSnapshot>;
	reset(): Promise<SandboxSnapshot>;
	fetch(request: Request): Promise<Response>;
	dispose(): Promise<void>;
};

function isAutoStateQuery(op: SandboxOperation): boolean {
	if (op.mode !== "query" || op.implementation !== "ok") return false;
	if (!op.requestSchema) return true;
	if (op.requestSchema.kind !== "object") return false;
	return Object.values(op.requestSchema.properties).every((p) => p.optional);
}

function collectPortEvents(
	steps: readonly StoryboardStep[],
	out: SandboxPortEvent[] = [],
): SandboxPortEvent[] {
	for (const step of steps) {
		if (step.kind === "port") {
			out.push({
				id: step.id,
				port: step.target,
				method: step.method ?? "",
				...(step.input !== undefined ? { input: step.input } : {}),
				status: step.status,
				durationMs: step.durationMs,
			});
		}
		if (step.children.length > 0) collectPortEvents(step.children, out);
	}
	return out;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
	});
}

/**
 * Boot a live in-memory sandbox for a Telos application: fresh PGlite databases,
 * frozen TestClock, explicit JobStore queue, live read-query snapshots, and
 * causal storyboard tracing per interactive action.
 */
export async function createSandboxRuntime(
	rawRoot: string,
): Promise<SandboxRuntime> {
	const root = resolve(rawRoot);
	logger.level = "silent";
	const { manifest } = generate(root);
	const descriptor = buildSandboxDescriptor(root);
	const clock = new TestClock();
	const app: RunningApp = await startApp({
		root,
		manifest,
		mode: "test",
		clock,
	});

	const autoQueries = descriptor.modules
		.flatMap((m) => m.operations)
		.filter(isAutoStateQuery);
	const timeline: StoryboardStep[] = [];

	async function recordAction<T>(
		name: string,
		fn: () => Promise<T>,
	): Promise<{
		readonly result: T;
		readonly steps: readonly StoryboardStep[];
	}> {
		resetStoryboardBuffer();
		enableStoryboardInMemory(true);
		beginStoryboardScenario({ file: "sandbox", name });
		try {
			const result = await fn();
			endStoryboardScenario("passed");
			const captured = storyboardSnapshot().scenarios[0]?.steps ?? [];
			timeline.push(...captured);
			return { result, steps: captured };
		} finally {
			enableStoryboardInMemory(false);
		}
	}

	async function readLiveState(): Promise<SandboxStateEntry[]> {
		enableStoryboardInMemory(false);
		const entries: SandboxStateEntry[] = [];
		for (const op of autoQueries) {
			try {
				const contract = endpointContract(op.address);
				const res = await captureInvocation(() =>
					execute(contract, op.requestSchema ? {} : undefined),
				);
				if (res.ok) {
					entries.push({ address: op.address, ok: true, value: res.value });
				} else {
					entries.push({
						address: op.address,
						ok: false,
						error: `${res.error.code}: ${res.error.message}`,
					});
				}
			} catch (err) {
				entries.push({
					address: op.address,
					ok: false,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		return entries;
	}

	async function readJobs(): Promise<SandboxSnapshot["jobs"]> {
		if (!app.jobs) {
			return { pending: 0, succeeded: 0, failed: 0, items: [] };
		}
		enableStoryboardInMemory(false);
		await app.jobs.relay?.();
		const items = await app.jobs.list(undefined, 100);
		return {
			pending: items.filter((j) => j.status === "pending").length,
			succeeded: items.filter((j) => j.status === "succeeded").length,
			failed: items.filter((j) => j.status === "failed").length,
			items: items.map((j) => ({
				id: j.id,
				operation: j.operation,
				status: j.status,
				attempts: j.attempts,
				...(j.input !== undefined ? { input: j.input } : {}),
				...(j.error ? { error: j.error } : {}),
			})),
		};
	}

	async function snapshot(): Promise<SandboxSnapshot> {
		const [state, jobs] = await Promise.all([readLiveState(), readJobs()]);
		return {
			clock: clock.iso(),
			jobs,
			state,
			timeline: [...timeline],
			ports: collectPortEvents(timeline),
			generatedTest: generateBehaviorTestFromTimeline(
				descriptor.application,
				timeline,
			),
		};
	}

	async function invokeOp(
		address: string,
		input?: unknown,
	): Promise<SandboxActionResponse> {
		const contract = endpointContract(address);
		const { result, steps } = await recordAction(address, () =>
			captureInvocation(() =>
				execute(contract, contract.request ? input : undefined),
			),
		);
		const snap = await snapshot();
		if (result.ok) {
			return {
				ok: true,
				...(result.value !== undefined ? { value: result.value } : {}),
				steps,
				snapshot: snap,
			};
		}
		return {
			ok: false,
			kind: result.kind,
			error: result.error,
			steps,
			snapshot: snap,
		};
	}

	async function enqueueOp(
		address: string,
		input?: unknown,
		key?: string,
	): Promise<SandboxActionResponse> {
		const contract = endpointContract(address);
		const { result, steps } = await recordAction(`enqueue:${address}`, () =>
			captureInvocation(() =>
				enqueue(
					contract,
					contract.request ? input : undefined,
					key ? { key } : undefined,
				),
			),
		);
		const snap = await snapshot();
		if (result.ok) {
			return {
				ok: true,
				...(result.value !== undefined ? { value: result.value } : {}),
				steps,
				snapshot: snap,
			};
		}
		return {
			ok: false,
			kind: result.kind,
			error: result.error,
			steps,
			snapshot: snap,
		};
	}

	async function drainJobs(): Promise<SandboxActionResponse> {
		if (!app.jobs) {
			return { ok: true, drained: 0, steps: [], snapshot: await snapshot() };
		}
		const jobsStore = app.jobs;
		const { result: drained, steps } = await recordAction("jobs.drain", () =>
			jobsStore.drain({ includeDelayed: true }),
		);
		return {
			ok: true,
			drained,
			value: { drained },
			steps,
			snapshot: await snapshot(),
		};
	}

	async function advanceClock(duration: string): Promise<SandboxSnapshot> {
		await recordAction(`clock.advance(${duration})`, async () => {
			clock.advance(duration);
		});
		return snapshot();
	}

	async function setClock(iso: string): Promise<SandboxSnapshot> {
		await recordAction(`clock.set(${iso})`, async () => {
			clock.set(iso);
		});
		return snapshot();
	}

	async function reset(): Promise<SandboxSnapshot> {
		enableStoryboardInMemory(false);
		await app.reset();
		clock.reset();
		timeline.length = 0;
		resetStoryboardBuffer();
		return snapshot();
	}

	const html = renderSandboxHtml(descriptor, {
		standalone: true,
		apiBase: "/__sandbox/api",
	});

	async function fetchHandler(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (
			request.method === "GET" &&
			(url.pathname === "/" || url.pathname === "/index.html")
		) {
			return new Response(html, {
				status: 200,
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		}
		if (
			request.method === "GET" &&
			url.pathname === "/__sandbox/api/snapshot"
		) {
			return jsonResponse(await snapshot());
		}
		if (request.method === "POST" && url.pathname === "/__sandbox/api/invoke") {
			const body = (await request.json()) as {
				readonly address?: string;
				readonly input?: unknown;
			};
			if (!body.address) {
				return jsonResponse(
					{
						ok: false,
						error: { code: "bad_request", message: "Missing address." },
					},
					400,
				);
			}
			return jsonResponse(await invokeOp(body.address, body.input));
		}
		if (
			request.method === "POST" &&
			url.pathname === "/__sandbox/api/enqueue"
		) {
			const body = (await request.json()) as {
				readonly address?: string;
				readonly input?: unknown;
				readonly key?: string;
			};
			if (!body.address) {
				return jsonResponse(
					{
						ok: false,
						error: { code: "bad_request", message: "Missing address." },
					},
					400,
				);
			}
			return jsonResponse(await enqueueOp(body.address, body.input, body.key));
		}
		if (
			request.method === "POST" &&
			url.pathname === "/__sandbox/api/jobs/drain"
		) {
			return jsonResponse(await drainJobs());
		}
		if (
			request.method === "POST" &&
			url.pathname === "/__sandbox/api/clock/advance"
		) {
			const body = (await request.json()) as { readonly duration?: string };
			return jsonResponse(await advanceClock(body.duration ?? "1h"));
		}
		if (
			request.method === "POST" &&
			url.pathname === "/__sandbox/api/clock/set"
		) {
			const body = (await request.json()) as { readonly iso?: string };
			if (!body.iso) {
				return jsonResponse(
					{
						ok: false,
						error: { code: "bad_request", message: "Missing iso." },
					},
					400,
				);
			}
			return jsonResponse(await setClock(body.iso));
		}
		if (request.method === "POST" && url.pathname === "/__sandbox/api/reset") {
			return jsonResponse(await reset());
		}
		// Forward all other routes to the real in-memory Telos HTTP surface too!
		return app.fetch(request);
	}

	return {
		descriptor,
		snapshot,
		invoke: invokeOp,
		enqueue: enqueueOp,
		drainJobs,
		advanceClock,
		setClock,
		reset,
		fetch: fetchHandler,
		dispose: async () => {
			enableStoryboardInMemory(false);
			resetStoryboardBuffer();
			await app.dispose();
		},
	};
}
