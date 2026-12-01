import type { ControlRequest } from "telos/internal/control";
import type { DeploymentPlan } from "telos/platform";
import { expect, it, vi } from "vitest";
import { dispatchStageControl } from "./invocation.ts";

type Runtime = DeploymentPlan["runtimes"][number];
const runtime = (name: string): Runtime => ({
	name,
	entry: `runtimes/${name}/index.js`,
	modules: [name],
	routes: [],
	sha256: "test",
});
const primary = { ...runtime("api"), eventWorker: true } as const;
const worker = {
	...runtime("worker"),
	eventWorker: true,
	subscriptions: ["Notify"],
	mailers: ["Reports"],
	schedules: ["api.refresh"],
} as const;
const runtimes = [primary, worker, runtime("admin")];

it("routes operator requests to deployed owners and keeps stranded deliveries inspectable", async () => {
	const call = vi.fn(async () => ({ ok: true }) as const);
	for (const request of [
		{ action: "events.drain", subscription: "Notify" },
		{ action: "events.retry", subscription: "Notify", id: "delivery" },
		{ action: "events.replay", subscription: "Notify", id: "event" },
		{ action: "mail.inspect", mailer: "Reports", id: "receipt" },
		{ action: "schedules.run", schedule: "api.refresh" },
	] satisfies ControlRequest[]) {
		await dispatchStageControl(runtimes, request, call);
		expect(call).toHaveBeenLastCalledWith(worker, request);
	}
	const stranded = {
		action: "events.deliveries",
		subscription: "Retired",
	} as const;
	await dispatchStageControl(runtimes, stranded, call);
	expect(call).toHaveBeenLastCalledWith(primary, stranded);
});

it("reports progress from healthy runtimes when a stage-wide drain partially fails", async () => {
	const call = vi.fn(async (runtime: Runtime, request: ControlRequest) => {
		if (request.action === "events.summary")
			return {
				ok: true,
				value: [{ subscription: "Notify", status: "pending", count: 1 }],
			} as const;
		if (runtime.name === "worker") throw new Error("Runtime did not respond");
		return { ok: true, value: { processed: 2, handlers: [] } } as const;
	});
	expect(
		await dispatchStageControl(runtimes, { action: "events.drain" }, call),
	).toMatchObject({
		ok: false,
		error: {
			code: "events_drain_incomplete",
			details: {
				processed: 2,
				runtimes: [
					{ runtime: "api", ok: true },
					{ runtime: "worker", ok: false },
				],
				queues: [{ subscription: "Notify", status: "pending", count: 1 }],
			},
		},
	});
	expect(call.mock.calls.map(([runtime]) => runtime.name)).toEqual([
		"api",
		"worker",
		"api",
	]);
});
