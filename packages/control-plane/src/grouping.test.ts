import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pulumi from "@pulumi/pulumi";
import type {
	ConfigDocument,
	DeploymentPlan,
	EnvironmentConfig,
	Provider,
} from "telos/platform";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { materializeConfig } from "./document.ts";
import {
	type Assignment,
	assignProviders,
	groupTag,
	stageProgram,
} from "./program.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..", "examples", "shop");
const names = {
	runtimes: ["api", "worker", "jobs"],
	databases: [],
	webApps: [],
};
const shape = {
	application: "shop",
	stage: "prod",
	runtimes: [{ name: "api" }, { name: "worker" }, { name: "jobs" }],
	databases: [],
	webApps: [],
	secrets: [],
};

/** Two runtimes placed on one AWS account and region, with the options written in either order. */
const document = (first: "region" | "memoryMb"): ConfigDocument => {
	const placement = (order: "region" | "memoryMb") =>
		order === "region"
			? { aws: { region: "us-east-2", memoryMb: 512 } }
			: { aws: { memoryMb: 512, region: "us-east-2" } };
	return {
		version: 5,
		environments: {
			prod: {
				provider: { aws: { region: "us-east-1" } },
				services: {
					runtimes: {
						api: placement(first),
						worker: placement(first === "region" ? "memoryMb" : "region"),
					},
				},
			},
		},
	};
};
const same: ConfigDocument = {
	version: 5,
	environments: {
		prod: {
			provider: { aws: { region: "us-east-1" } },
			services: {
				runtimes: {
					api: { aws: { region: "us-east-2", memoryMb: 512 } },
					worker: { aws: { region: "us-east-2", memoryMb: 512 } },
				},
			},
		},
	},
};

const entryOf = async (config: ConfigDocument) =>
	(await materializeConfig(config, { root: ROOT, names })).environments
		.prod as EnvironmentConfig;

/** What a grouping says, without the provider objects: per group, its provider, whether it is main, and its tag. */
const described = (assignments: readonly Assignment[]) =>
	assignments.map((assignment) => ({
		provider: assignment.provider.name,
		main: assignment.main,
		runtimes: assignment.names.runtimes,
		tag:
			assignments.filter((a) => a.provider.name === assignment.provider.name)
				.length > 1 && !assignment.main
				? groupTag(assignment.names.runtimes)
				: undefined,
	}));

describe("provider identity", () => {
	it("gives placements equal in any option order one provider, as the same order does", async () => {
		const reordered = await entryOf(document("region"));
		const ordered = await entryOf(same);
		const runtimes = reordered.services?.runtimes ?? {};
		expect(runtimes.api).toBe(runtimes.worker);
		expect(ordered.services?.runtimes?.api).toBe(
			ordered.services?.runtimes?.worker,
		);
		// The same groups, the same main provider, the same tags: nothing is renamed by the order.
		expect(described(assignProviders(reordered, shape))).toEqual(
			described(assignProviders(ordered, shape)),
		);
		expect(described(assignProviders(reordered, shape))).toEqual([
			{
				provider: "aws",
				main: false,
				runtimes: ["api", "worker"],
				tag: "api-worker",
			},
			{ provider: "aws", main: true, runtimes: ["jobs"], tag: undefined },
		]);
		expect(
			described(assignProviders(await entryOf(document("memoryMb")), shape)),
		).toEqual(described(assignProviders(ordered, shape)));
	});
});

describe("stageProgram grouping", () => {
	pulumi.runtime.setMocks({
		newResource: (args) => ({ id: `${args.name}-id`, state: args.inputs }),
		call: (args) => args.inputs,
	});
	let scratch: string;
	beforeAll(() => {
		scratch = mkdtempSync(join(tmpdir(), "telos-grouping-"));
		mkdirSync(join(scratch, "stage"), { recursive: true });
	});
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	const plan: DeploymentPlan = {
		version: 1,
		application: "shop",
		stage: "prod",
		catalogFingerprint: "cat",
		runtimes: ["api", "worker", "jobs"].map((name) => ({
			name,
			modules: [],
			entry: `runtimes/${name}/index.js`,
			sha256: name,
			routes: [],
		})),
		databases: [],
		secrets: [],
		webApps: [],
	};

	const groupsFor = async () => {
		const groups: (string | undefined)[] = [];
		const aws = (): Provider => ({
			name: "aws",
			supports: ["runtime"],
			realize: (context) => {
				groups.push(context.group);
				return {
					runtimes: Object.fromEntries(
						context.plan.runtimes.map((runtime) => [
							runtime.name,
							{ url: pulumi.output(`https://${runtime.name}.example`) },
						]),
					),
				};
			},
		});
		const main = aws();
		const placed = aws();
		const entry: EnvironmentConfig = {
			provider: main,
			services: { runtimes: { api: placed, worker: placed } },
		};
		await stageProgram({
			root: scratch,
			stage: "prod",
			plan,
			entry,
			buildDirectory: join(scratch, "build"),
			stageDirectory: join(scratch, "stage"),
			secrets: {},
			readSecret: () => "",
			log: () => undefined,
			databases: {},
		})();
		return groups;
	};

	it("tags a placed group by its runtimes and leaves the main provider's untagged", async () => {
		expect(await groupsFor()).toEqual(["api-worker", undefined]);
	});
});
