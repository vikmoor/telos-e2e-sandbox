import { type ChildProcess, spawn } from "node:child_process";
import { watch } from "node:fs";
import { join, relative, resolve } from "node:path";
import { generate } from "@telos/compiler";
import type { WebApp, WebAppConfig } from "telos/web";
import { parseArgs } from "../args.ts";
import type { Command } from "../index.ts";

const IGNORED = ["node_modules/", ".telos/", ".git/", "dist/"];
const WEB_META = Symbol.for("telos.web");

function isBackendChange(
	root: string,
	file: string,
	webDirectories: readonly string[],
): boolean {
	const rel = relative(root, file).split("\\").join("/");
	if (IGNORED.some((prefix) => rel.startsWith(prefix))) return false;
	if (
		webDirectories.some(
			(directory) => rel === directory || rel.startsWith(`${directory}/`),
		)
	)
		return false;
	// Every backend file may be imported (source, template, configuration, or SQL).
	return true;
}

type WebProcess = {
	readonly name: string;
	readonly port: number;
	readonly child: ChildProcess;
};

async function startWebApps(
	root: string,
	apiUrl: string,
): Promise<WebProcess[]> {
	const { manifest } = generate(root);
	const started: WebProcess[] = [];
	for (const entry of manifest.webApps) {
		const module = (await import(resolve(root, entry.file))) as Record<
			string,
			unknown
		>;
		const app = module[entry.exportName] as WebApp | undefined;
		if (!app || app.kind !== "webApp") continue;
		const options = (
			app as unknown as Record<symbol, WebAppConfig | undefined>
		)[WEB_META];
		if (!options) continue;
		const [command, ...args] = options.local.command;
		if (!command) continue;
		const child = spawn(command, args, {
			cwd: resolve(root, entry.directory),
			stdio: "inherit",
			env: {
				...process.env,
				PORT: String(options.local.port),
				TELOS_API_URL: apiUrl,
				TELOS_API_PREFIX: app.api,
			},
		});
		started.push({ name: app.name, port: options.local.port, child });
		console.log(
			`telos dev: web app ${app.name} on http://localhost:${options.local.port} (api at ${app.api})`,
		);
	}
	return started;
}

export const dev: Command = {
	name: "dev",
	summary:
		"Run the app and its web apps locally; the API restarts on backend changes",
	async run({ root, args }) {
		const { flags } = parseArgs(args);
		const port = flags.port ?? "3000";
		const entry = join(import.meta.dirname, "..", "dev-entry.ts");
		const { manifest } = generate(root);
		const webDirectories = manifest.webApps.map((app) => app.directory);
		let child: ChildProcess | undefined;
		let restarting = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const start = () => {
			child = spawn("bun", [entry, "--root", root, "--port", port], {
				stdio: "inherit",
				cwd: root,
			});
			child.on("exit", (code) => {
				if (restarting) return;
				if (code !== 0)
					console.error(
						`telos dev: app exited with code ${code}; waiting for changes`,
					);
			});
		};
		const stop = () =>
			new Promise<void>((resolve) => {
				if (!child || child.exitCode !== null) return resolve();
				child.once("exit", () => resolve());
				child.kill("SIGTERM");
			});
		const restart = async (reason: string) => {
			restarting = true;
			console.log(`telos dev: ${reason}, restarting`);
			await stop();
			restarting = false;
			start();
		};

		start();
		const webApps = await startWebApps(root, `http://localhost:${port}`);
		const watcher = watch(root, { recursive: true }, (_event, filename) => {
			if (
				!filename ||
				!isBackendChange(root, join(root, filename), webDirectories)
			)
				return;
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => void restart(`${filename} changed`), 150);
		});

		await new Promise<void>((resolve) => {
			const quit = async () => {
				restarting = true;
				watcher.close();
				for (const app of webApps) app.child.kill("SIGTERM");
				await stop();
				resolve();
			};
			process.on("SIGINT", () => void quit());
			process.on("SIGTERM", () => void quit());
		});
	},
};
