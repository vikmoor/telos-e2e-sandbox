import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	callControl,
	lockHost,
	serveControl,
} from "telos/internal/control-socket";
import type { DeployedApp } from "telos/internal/deployed";
import type {
	DeployContext,
	DeploymentReceipt,
	Provider,
	ServeContext,
} from "telos/platform";

export type LocalProviderOptions = {
	/** Port `telos serve` listens on. Default 4000. */
	readonly port?: number;
};

const RELEASES = "releases";

/** Where a database lives for this stage: an embedded PGlite directory. */
function databaseUrl(
	context: Pick<DeployContext, "stageDirectory">,
	name: string,
): string {
	return `pglite://${join(context.stageDirectory, "databases", name)}`;
}

/** The bundle marks local-only drivers external; put them beside the release so Node resolution finds them. */
function linkDrivers(releaseDirectory: string): void {
	const pglite = dirname(
		import.meta
			.resolve("@electric-sql/pglite/package.json")
			.replace("file://", ""),
	);
	const target = join(
		releaseDirectory,
		"node_modules",
		"@electric-sql",
		"pglite",
	);
	mkdirSync(dirname(target), { recursive: true });
	if (!existsSync(target)) symlinkSync(pglite, target, "dir");
}

/**
 * Load the application's runtimes into this process. A split application's
 * runtimes each load from their own bundle, with their own state, and reach
 * each other through their control paths; the first answers for all of them.
 */
async function loadRuntime(
	context: ServeContext,
	worker: boolean,
): Promise<DeployedApp> {
	const [runtime, ...others] = context.plan.runtimes;
	if (!runtime) throw new Error("Nothing to invoke: the plan has no runtimes.");
	if (
		others.length > 0 &&
		context.plan.databases.some((database) => database.name === "TelosJobs")
	)
		throw new Error(
			"The local provider cannot run background commands in an application with several runtimes: they would share one embedded jobs database. Run it with `telos dev`, or deploy it to a hosted environment.",
		);
	process.env.TELOS_BINDINGS = JSON.stringify({
		databases: Object.fromEntries(
			context.plan.databases.map((database) => [
				database.name,
				{ url: databaseUrl(context, database.name) },
			]),
		),
		secrets: context.secrets,
		jobsWorker: worker,
	});
	const apps = new Map<string, DeployedApp>();
	for (const each of context.plan.runtimes) {
		const module = await import(
			join(context.stageDirectory, "current", each.name, "index.js")
		);
		apps.set(each.name, module.default as DeployedApp);
	}
	const primary = apps.get(runtime.name) as DeployedApp;
	if (apps.size === 1) return primary;
	for (const app of apps.values())
		app.connect(async (name, request) => {
			const target = apps.get(name);
			if (!target) throw new Error(`There is no runtime "${name}".`);
			return target.control(request);
		});
	return {
		...primary,
		dispose: async () => {
			for (const app of apps.values()) await app.dispose();
		},
	};
}

/**
 * Realize a plan on this machine: migrate embedded databases under the
 * stage directory, copy each runtime bundle into an immutable release, and
 * serve the API and web assets from one origin with `telos serve`.
 */
export function local(options: LocalProviderOptions = {}): Provider {
	const port = options.port ?? 4000;
	return {
		name: "local",
		supports: ["database", "runtime", "webApp"],
		async deploy(context) {
			const databases: Record<string, { url: string }> = {};
			for (const database of context.plan.databases) {
				const url = databaseUrl(context, database.name);
				mkdirSync(url.slice("pglite://".length), { recursive: true });
				databases[database.name] = { url };
			}
			const runtimes: DeploymentReceipt["runtimes"][number][] = [];
			// One release holds every runtime, named by the first; a single runtime keeps the name it always had.
			const release = join(
				context.stageDirectory,
				RELEASES,
				(context.plan.runtimes.length === 1
					? (context.plan.runtimes[0]?.sha256 ?? "")
					: createHash("sha256")
							.update(context.plan.runtimes.map((r) => r.sha256).join(":"))
							.digest("hex")
				).slice(0, 12),
			);
			rmSync(release, { recursive: true, force: true });
			for (const runtime of context.plan.runtimes) {
				cpSync(
					dirname(join(context.buildDirectory, runtime.entry)),
					join(release, runtime.name),
					{ recursive: true },
				);
				linkDrivers(join(release, runtime.name));
				const current = join(context.stageDirectory, "current");
				rmSync(current, { recursive: true, force: true });
				symlinkSync(release, current, "dir");
				context.log(
					`runtime ${runtime.name}: release ${runtime.sha256.slice(0, 12)}`,
				);
				runtimes.push({
					name: runtime.name,
					sha256: runtime.sha256,
					url: `http://localhost:${port}`,
				});
			}
			const webApps: DeploymentReceipt["webApps"][number][] = [];
			for (const app of context.plan.webApps) {
				const target = join(context.stageDirectory, "web", app.name);
				rmSync(target, { recursive: true, force: true });
				cpSync(join(context.buildDirectory, app.assets), target, {
					recursive: true,
				});
				webApps.push({ name: app.name, url: `http://localhost:${port}` });
			}
			writeFileSync(
				join(context.stageDirectory, "plan.json"),
				`${JSON.stringify(context.plan, null, "\t")}\n`,
			);
			return {
				receipt: {
					version: 1,
					application: context.plan.application,
					stage: context.stage,
					provider: "local",
					deployedAt: new Date().toISOString(),
					catalogFingerprint: context.plan.catalogFingerprint,
					runtimes,
					webApps,
					details: {
						stageDirectory: context.stageDirectory,
						port: String(port),
					},
				},
				databases,
			};
		},
		async destroy(context) {
			for (const entry of [
				"current",
				"releases",
				"databases",
				"web",
				"plan.json",
			]) {
				rmSync(join(context.stageDirectory, entry), {
					recursive: true,
					force: true,
				});
			}
			context.log(`removed ${context.stageDirectory}`);
		},
		async control(context, request) {
			const directory = join(context.stageDirectory, "control");
			const running = await callControl(directory, request);
			if (running) return running;
			const unlock = lockHost(directory);
			let app: DeployedApp | undefined;
			try {
				app = await loadRuntime(context, false);
				return await app.control(request);
			} finally {
				await app?.dispose();
				unlock();
			}
		},
		async serve(context) {
			const plan = context.plan;
			const runtime = plan.runtimes[0];
			if (!runtime)
				throw new Error("Nothing to serve: the plan has no runtimes.");
			const controlDirectory = join(context.stageDirectory, "control");
			const unlock = lockHost(controlDirectory);
			let module: DeployedApp;
			try {
				module = await loadRuntime(context, true);
			} catch (error) {
				unlock();
				throw error;
			}
			const stopControl = await serveControl(controlDirectory, (request) =>
				module.control(request),
			);
			const webApp = plan.webApps[0];
			const assets = webApp
				? join(context.stageDirectory, "web", webApp.name)
				: undefined;
			const apiPrefix = webApp?.api ?? "/api";
			const server = Bun.serve({
				port,
				fetch: async (request) => {
					const url = new URL(request.url);
					if (
						url.pathname === apiPrefix ||
						url.pathname.startsWith(`${apiPrefix}/`)
					) {
						url.pathname = url.pathname.slice(apiPrefix.length) || "/";
						return module.fetch(new Request(url.toString(), request));
					}
					if (!assets) return module.fetch(request);
					const file = resolve(assets, `.${url.pathname}`);
					if (
						file.startsWith(assets) &&
						existsSync(file) &&
						!file.endsWith("/")
					) {
						const stat = await Bun.file(file).exists();
						if (stat && !(await isDirectory(file)))
							return new Response(Bun.file(file));
					}
					if (webApp?.spa)
						return new Response(readFileSync(join(assets, "index.html")), {
							headers: { "content-type": "text/html; charset=utf-8" },
						});
					return new Response("Not found", { status: 404 });
				},
			});
			context.log(
				`serving ${plan.application} (${context.stage}) on http://localhost:${server.port}; api at ${apiPrefix}`,
			);
			try {
				await new Promise<void>((done) => {
					const stop = () => {
						server.stop(true);
						done();
					};
					process.on("SIGINT", stop);
					process.on("SIGTERM", stop);
				});
			} finally {
				await stopControl();
				await module.dispose();
				unlock();
			}
		},
	};
}

async function isDirectory(path: string): Promise<boolean> {
	const { stat } = await import("node:fs/promises");
	return (await stat(path)).isDirectory();
}
