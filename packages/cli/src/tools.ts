import { spawnSync } from "node:child_process";
import type { HostCheck } from "telos/platform";

/** One way to install a tool on this machine, tried in order. */
export type InstallStrategy = {
	readonly label: string;
	readonly available: () => boolean;
	/** Command to run with the terminal attached, or undefined for instructions only. */
	readonly command?: readonly string[];
	readonly instructions?: string;
};

export type Tool = {
	readonly name: string;
	readonly purpose: string;
	readonly required: boolean;
	readonly detect: () => Promise<{
		readonly installed: boolean;
		readonly detail: string;
	}>;
	readonly strategies: readonly InstallStrategy[];
	/** Managed tools install themselves without a package manager. */
	readonly install?: (log: (message: string) => void) => Promise<void>;
};

const onPath = (binary: string) =>
	spawnSync(binary, ["--version"], { encoding: "utf8" }).status === 0;
const has = (binary: string) => () => onPath(binary);

async function pulumiTool(): Promise<Tool> {
	const cp = await import("@telos/control-plane");
	return {
		name: "pulumi",
		purpose:
			"realizes every stage that is not this machine; telos manages its own copy, pinned to the SDK version",
		required: true,
		detect: async () => ({
			installed: cp.pulumiInstalled(),
			detail: cp.pulumiInstalled()
				? `${cp.pulumiVersion()} at ${cp.pulumiRoot()}`
				: `${cp.pulumiVersion()} not installed yet`,
		}),
		strategies: [],
		install: async (log) => {
			await cp.ensurePulumi(log);
		},
	};
}

const awsCliTool: Tool = {
	name: "aws-cli",
	purpose:
		"only needed to create IAM Identity Center (SSO) profiles; access-key profiles are written by telos",
	required: false,
	detect: async () => {
		const result = spawnSync("aws", ["--version"], { encoding: "utf8" });
		return result.status === 0
			? {
					installed: true,
					detail: result.stdout.trim().split(" ")[0] ?? "installed",
				}
			: { installed: false, detail: "not on PATH" };
	},
	strategies: [
		{
			label: "mise",
			available: has("mise"),
			command: ["mise", "use", "-g", "awscli@latest"],
		},
		{
			label: "Homebrew",
			available: has("brew"),
			command: ["brew", "install", "awscli"],
		},
		{
			label: "winget",
			available: has("winget"),
			command: ["winget", "install", "Amazon.AWSCLI"],
		},
		{
			label: "installer",
			available: () => true,
			instructions:
				"https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html",
		},
	],
};

const dockerTool: Tool = {
	name: "docker",
	purpose: "optional: runs a real Postgres for concurrency tests",
	required: false,
	detect: async () => {
		const result = spawnSync("docker", ["--version"], { encoding: "utf8" });
		return result.status === 0
			? { installed: true, detail: result.stdout.trim() }
			: { installed: false, detail: "not on PATH" };
	},
	strategies: [
		{
			label: "installer",
			available: () => true,
			instructions: "https://docs.docker.com/get-docker/",
		},
	],
};

/** Tools a set of providers needs: Pulumi for anything beyond this machine, the AWS CLI for AWS. */
export async function toolsFor(
	providers: readonly string[],
): Promise<readonly Tool[]> {
	const tools: Tool[] = [];
	if (providers.some((provider) => provider !== "local"))
		tools.push(await pulumiTool());
	if (providers.includes("aws")) tools.push(awsCliTool);
	return tools;
}

export async function allTools(): Promise<readonly Tool[]> {
	return [await pulumiTool(), awsCliTool, dockerTool];
}

export function firstStrategy(tool: Tool): InstallStrategy | undefined {
	return tool.strategies.find((strategy) => strategy.available());
}

/** Install through the first available strategy, or return instructions. */
export async function installTool(
	tool: Tool,
	log: (message: string) => void,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
	if (tool.install) {
		await tool.install(log);
		return { ok: true, detail: (await tool.detect()).detail };
	}
	const strategy = firstStrategy(tool);
	if (!strategy)
		return { ok: false, detail: "no install strategy for this machine" };
	if (!strategy.command)
		return { ok: false, detail: `install it from ${strategy.instructions}` };
	log(`running: ${strategy.command.join(" ")}`);
	const result = spawnSync(
		strategy.command[0] as string,
		strategy.command.slice(1),
		{ stdio: "inherit" },
	);
	if (result.status !== 0)
		return {
			ok: false,
			detail: `${strategy.label} exited with ${result.status}`,
		};
	return { ok: true, detail: (await tool.detect()).detail };
}

/** Doctor lines for a provider's tools. Optional tools never fail the check. */
export async function toolChecks(
	providers: readonly string[],
): Promise<readonly HostCheck[]> {
	const checks: HostCheck[] = [];
	for (const tool of await toolsFor(providers)) {
		const status = await tool.detect();
		if (status.installed) {
			checks.push({ name: tool.name, ok: true, detail: status.detail });
			continue;
		}
		const strategy = firstStrategy(tool);
		const fix = tool.install
			? `installed automatically on first deploy, or now with: telos tools install ${tool.name}`
			: strategy?.command
				? `run: telos tools install ${tool.name} (${strategy.command.join(" ")})`
				: `see ${strategy?.instructions ?? "the tool's documentation"}`;
		checks.push({
			name: tool.name,
			ok: !tool.required || Boolean(tool.install),
			detail: `${status.detail}; ${tool.required ? "" : "optional, "}${fix}`,
		});
	}
	return checks;
}
