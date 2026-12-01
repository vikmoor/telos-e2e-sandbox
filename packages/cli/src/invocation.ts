import { Console } from "node:console";
import { join } from "node:path";
import { generate } from "@telos/compiler";
import {
	assignProviders,
	loadConfig,
	loadHost,
	providerForComponent,
	readPlan,
	resolveScope,
	stageDirectory,
	stageSecrets,
} from "@telos/control-plane";
import type { ControlRequest } from "telos/internal/control";
import { callControl } from "telos/internal/control-socket";
import { startApp } from "telos/internal/host";
import type { InvocationResult } from "telos/internal/invoke";
import { logger } from "telos/internal/runtime";
import type { DeploymentPlan } from "telos/platform";
import { buildDirectory } from "./build.ts";

async function dispatchInternal(
	root: string,
	environment: string | undefined,
	request: ControlRequest,
): Promise<InvocationResult> {
	if (!environment || environment === "local") {
		const running = await callControl(join(root, ".telos", "local"), request);
		if (running) return running;
		const { manifest } = generate(root);
		logger.level = "silent";
		const app = await startApp({
			root,
			manifest,
			mode: "local",
			worker: false,
		});
		try {
			return await app.control(request);
		} finally {
			await app.dispose();
		}
	}
	const stage = environment;
	const [loaded, host] = await Promise.all([
		loadConfig(root),
		loadHost(root, stage),
	]);
	const plan = readPlan(root, stage);
	if (!plan)
		throw new Error(
			`No deployment plan for "${stage}". Deploy or sync this environment first.`,
		);
	const scope = await resolveScope(loaded, host, plan.application, stage);
	const receipt = await host.records.getReceipt(plan.application, stage);
	if (!receipt) throw new Error(`No deployment receipt for "${stage}".`);
	const call: RuntimeControl = async (runtime, request) => {
		const provider = providerForComponent(scope.entry, "runtime", runtime.name);
		if (!provider.control)
			throw new Error(
				`Provider "${provider.name}" does not support operator invocation.`,
			);
		return provider.control(
			{
				root,
				stage,
				plan:
					provider.name === "local" ? plan : { ...plan, runtimes: [runtime] },
				receipt,
				buildDirectory: buildDirectory(root),
				stageDirectory: stageDirectory(root, stage),
				secrets:
					provider.name === "local"
						? await stageSecrets(
								host,
								scope,
								plan,
								assignProviders(scope.entry, plan),
							)
						: {},
				log: (message) => console.error(message),
			},
			request,
		);
	};

	return dispatchStageControl(plan.runtimes, request, call);
}

type Runtime = DeploymentPlan["runtimes"][number];
type RuntimeControl = (
	runtime: Runtime,
	request: ControlRequest,
) => Promise<InvocationResult>;

export async function dispatchStageControl(
	deployed: readonly Runtime[],
	request: ControlRequest,
	call: RuntimeControl,
): Promise<InvocationResult> {
	const primary = deployed[0];
	if (!primary) throw new Error("No deployed runtime.");

	if (request.action === "events.drain" && request.subscription === undefined) {
		const workers = deployed.filter((runtime) => runtime.eventWorker);
		const runtimes = [];
		let partial = false;
		let processed = 0;
		for (const runtime of workers.length ? workers : [primary]) {
			try {
				const result = await call(runtime, { ...request, summary: false });
				runtimes.push({ runtime: runtime.name, ...result });
				partial ||= !result.ok;
				if (
					result.ok &&
					result.value &&
					typeof result.value === "object" &&
					"processed" in result.value &&
					typeof result.value.processed === "number"
				)
					processed += result.value.processed;
			} catch (error) {
				partial = true;
				runtimes.push({
					runtime: runtime.name,
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		let summary: InvocationResult;
		try {
			summary = await call(primary, { action: "events.summary" });
		} catch (error) {
			summary = {
				ok: false,
				kind: "failed",
				error: {
					code: "events_summary_failed",
					message: error instanceof Error ? error.message : String(error),
				},
			};
		}
		const details = {
			processed,
			runtimes,
			...(summary.ok
				? { queues: summary.value }
				: { summaryError: summary.error }),
		};
		if (partial || !summary.ok)
			return {
				ok: false,
				kind: "failed",
				error: {
					code: "events_drain_incomplete",
					message: "Stage drain did not complete on every runtime.",
					details,
				},
			};
		return { ok: true, value: details };
	}

	let runtime = primary;
	if ("subscription" in request && request.subscription !== undefined) {
		const subscription = request.subscription;
		runtime =
			deployed.find((entry) => entry.subscriptions?.includes(subscription)) ??
			primary;
		// The operator runtime also sees deliveries left behind by removed subscriptions.
	} else if (
		request.action === "audit.list" ||
		request.action === "audit.inspect"
	) {
		runtime =
			deployed.find((entry) => entry.modules.includes(request.module)) ??
			primary;
	} else if (request.action === "mail.inspect") {
		runtime =
			deployed.find((entry) => entry.mailers?.includes(request.mailer)) ??
			primary;
	} else if (request.action === "schedules.run") {
		runtime =
			deployed.find((entry) => entry.schedules?.includes(request.schedule)) ??
			deployed.find((entry) =>
				entry.modules.includes(request.schedule.split(".")[0] ?? ""),
			) ??
			primary;
	}
	return call(runtime, request);
}

/** Reserve stdout for the result envelope, including when app adapters log. */
export async function dispatch(
	root: string,
	environment: string | undefined,
	request: ControlRequest,
): Promise<InvocationResult> {
	const write = process.stdout.write;
	const previousConsole = globalThis.console;
	const stderrConsole = new Console({
		stdout: process.stderr,
		stderr: process.stderr,
	});
	globalThis.console = new Proxy(previousConsole, {
		get(target, key) {
			const source = Reflect.has(stderrConsole, key) ? stderrConsole : target;
			const value = Reflect.get(source, key);
			return typeof value === "function" ? value.bind(source) : value;
		},
	});
	const level = process.env.TELOS_LOG_LEVEL;
	const previousLoggerLevel = logger.level;
	process.stdout.write = process.stderr.write.bind(process.stderr);
	process.env.TELOS_LOG_LEVEL = "silent";
	logger.level = "silent";
	try {
		return await dispatchInternal(root, environment, request);
	} finally {
		process.stdout.write = write;
		globalThis.console = previousConsole;
		logger.level = previousLoggerLevel;
		if (level === undefined) delete process.env.TELOS_LOG_LEVEL;
		else process.env.TELOS_LOG_LEVEL = level;
	}
}

export function printInvocation(result: InvocationResult): void {
	console.log(JSON.stringify(result, null, 2));
	if (!result.ok) process.exitCode = result.kind === "rejected" ? 1 : 2;
}
