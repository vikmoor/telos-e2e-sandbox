import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Command } from "../index.ts";

const usage = "Usage: telos new <directory> [--no-install]";
const template = resolve(import.meta.dirname, "../../starter");
const workspace = resolve(import.meta.dirname, "../../../..");
const frameworkDirectory = "vendor/telos";
const frameworkPackages = {
	telos: "packages/telos",
	"@telos/cli": "packages/cli",
	"@telos/compiler": "packages/compiler",
	"@telos/control-plane": "packages/control-plane",
	"@telos/provider-aws": "packages/providers/aws",
	"@telos/provider-cloudflare": "packages/providers/cloudflare",
	"@telos/provider-local": "packages/providers/local",
	"@telos/provider-neon": "packages/providers/neon",
	"@telos/provider-upstash": "packages/providers/upstash",
	"@telos/neon-sdk": "packages/providers/neon/sdk/nodejs",
};
type StarterPackage = {
	name: string;
	dependencies: Record<string, string>;
	devDependencies: Record<string, string>;
	overrides?: Record<string, string>;
};
type FrameworkPackage = {
	version: string;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
};

function archiveName(name: string): string {
	return `${name.replace(/^@telos\//u, "")}.tgz`;
}

function installedArchives(): string | undefined {
	let current = import.meta.dirname;
	while (current !== dirname(current)) {
		const directory = join(current, frameworkDirectory);
		if (
			Object.keys(frameworkPackages).every((name) =>
				existsSync(join(directory, archiveName(name))),
			)
		)
			return directory;
		current = dirname(current);
	}
}

function packFramework(vendor: string): void {
	const packages = Object.entries(frameworkPackages).map(([name, location]) => {
		const source = join(workspace, location);
		const manifest = JSON.parse(
			readFileSync(join(source, "package.json"), "utf8"),
		) as FrameworkPackage;
		return { name, source, manifest };
	});
	const versions = new Map(
		packages.map(({ name, manifest }) => [name, manifest.version]),
	);
	const staging = mkdtempSync(join(tmpdir(), "telos-pack-"));
	try {
		for (const { name, source, manifest } of packages) {
			const archive = archiveName(name);
			const directory = join(staging, basename(archive, ".tgz"));
			mkdirSync(directory);
			for (const dependencies of [
				manifest.dependencies,
				manifest.devDependencies,
				manifest.peerDependencies,
			]) {
				for (const [dependency, version] of Object.entries(
					dependencies ?? {},
				)) {
					if (version !== "workspace:*") continue;
					const resolved = versions.get(dependency);
					if (!resolved || !dependencies)
						throw new Error(
							`Missing workspace package "${dependency}" required by ${name}.`,
						);
					dependencies[dependency] = resolved;
				}
			}
			writeFileSync(join(directory, "package.json"), JSON.stringify(manifest));
			const entries = name === "@telos/neon-sdk" ? ["bin"] : ["src"];
			if (name === "@telos/cli") entries.push("starter");
			for (const entry of entries) {
				cpSync(join(source, entry), join(directory, entry), {
					recursive: true,
					filter: (path) => {
						const file = basename(path);
						if (
							file.startsWith(".") ||
							file === "node_modules" ||
							file === "dist"
						)
							return false;
						if (statSync(path).isDirectory()) return true;
						if (entry === "starter") return file !== "bun.lock";
						return (
							/\.(?:ts|js|json)$/u.test(file) && !file.endsWith(".test.ts")
						);
					},
				});
			}
			const packed = Bun.spawnSync(
				[
					process.execPath,
					"pm",
					"pack",
					"--ignore-scripts",
					"--quiet",
					"--filename",
					join(vendor, archive),
				],
				{ cwd: directory },
			);
			if (!packed.success)
				throw new Error(
					`Could not package ${name}.\n${packed.stderr.toString().trim()}`,
				);
		}
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

function bundleFramework(root: string): Record<string, string> {
	const archives = installedArchives();
	if (!archives && !existsSync(join(workspace, "packages/telos/package.json")))
		throw new Error(
			"Run telos new from a Telos source checkout or a generated starter with its vendor/telos archives.",
		);

	const vendor = join(root, frameworkDirectory);
	mkdirSync(vendor, { recursive: true });
	const versions: Record<string, string> = {};
	if (!archives) packFramework(vendor);
	for (const name of Object.keys(frameworkPackages)) {
		const file = archiveName(name);
		if (archives) cpSync(join(archives, file), join(vendor, file));
		versions[name] = `file:${frameworkDirectory}/${file}`;
	}
	return versions;
}

function containingWorkspace(destination: string): string | undefined {
	let parent = realpathSync(dirname(destination));
	const target = join(parent, basename(destination));
	for (;;) {
		const manifest = join(parent, "package.json");
		if (existsSync(manifest)) {
			const { workspaces } = JSON.parse(readFileSync(manifest, "utf8")) as {
				workspaces?: string[] | { packages?: string[] };
			};
			const patterns = Array.isArray(workspaces)
				? workspaces
				: workspaces?.packages;
			const path = relative(parent, target).replaceAll("\\", "/");
			if (
				patterns?.some((pattern) =>
					new Bun.Glob(pattern.replace(/^\.\//u, "").replace(/\/$/u, "")).match(
						path,
					),
				)
			)
				return parent;
		}
		const next = dirname(parent);
		if (next === parent) return;
		parent = next;
	}
}

export const newApp: Command = {
	name: "new",
	summary: "Create a standalone Notes starter, e.g. telos new my-app",
	help: usage,
	async run({ root, args }) {
		const [directory, option] = args;
		if (
			!directory ||
			directory.startsWith("-") ||
			args.length > 2 ||
			(option !== undefined && option !== "--no-install")
		)
			throw new Error(usage);

		const destination = resolve(root, directory);
		const name = basename(destination);
		if (!/^[a-z][a-z0-9-]*$/u.test(name))
			throw new Error(
				"The project directory name must be lowercase kebab-case.",
			);
		const parentWorkspace = containingWorkspace(destination);
		if (parentWorkspace)
			throw new Error(
				`Choose a destination outside the workspace at ${parentWorkspace} so the starter gets its own lockfile.`,
			);
		try {
			mkdirSync(destination);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST")
				throw new Error(`Destination already exists: ${destination}`);
			throw error;
		}

		try {
			cpSync(template, destination, {
				recursive: true,
				filter: (path) =>
					!basename(path).startsWith(".") &&
					!["node_modules", "dist", "bun.lock"].includes(basename(path)),
			});
			const framework = bundleFramework(destination);
			const packagePath = join(destination, "package.json");
			const pkg = JSON.parse(
				readFileSync(packagePath, "utf8"),
			) as StarterPackage;
			pkg.name = name;
			for (const [name, version] of Object.entries(framework)) {
				const dependencies =
					name === "telos" ? pkg.dependencies : pkg.devDependencies;
				dependencies[name] = version;
			}
			pkg.overrides = framework;
			writeFileSync(packagePath, `${JSON.stringify(pkg, null, "\t")}\n`);
			const appPath = join(destination, "telos.app.ts");
			writeFileSync(
				appPath,
				readFileSync(appPath, "utf8").replace(
					'"telos-starter"',
					JSON.stringify(name),
				),
			);
			renameSync(
				join(destination, "gitignore"),
				join(destination, ".gitignore"),
			);
		} catch (error) {
			rmSync(destination, { recursive: true, force: true });
			throw error;
		}

		console.log(`Created Telos app in ${destination}`);
		if (option !== "--no-install") {
			const install = Bun.spawnSync([process.execPath, "install"], {
				cwd: destination,
				stdio: ["inherit", "inherit", "inherit"],
			});
			if (!install.success)
				throw new Error(
					`Install failed. The starter is saved at ${destination}. Run bun install there to retry.`,
				);
		}
		const relativeDirectory = `'${directory.replaceAll("'", "'\\''")}'`;
		console.log(`  cd ${relativeDirectory}`);
		if (option === "--no-install") console.log("  bun install");
		console.log("  bun run dev");
	},
};
