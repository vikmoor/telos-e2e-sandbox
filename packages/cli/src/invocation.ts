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
	const runtime = plan.runtimes[0];
	if (!runtime) throw new Error("No deployed runtime.");
	const provider = providerForComponent(scope.entry, "runtime", runtime.name);
	if (!provider.control)
		throw new Error(
			`Provider "${provider.name}" does not support operator invocation.`,
		);
	const receipt = await host.records.getReceipt(plan.application, stage);
	if (!receipt) throw new Error(`No deployment receipt for "${stage}".`);
	return provider.control(
		{
			root,
			stage,
			plan,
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
