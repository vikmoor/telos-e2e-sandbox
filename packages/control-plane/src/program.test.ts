import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pulumi from "@pulumi/pulumi";
import type { DeploymentPlan, Provider } from "telos/platform";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OUTPUT, stageProgram } from "./program.ts";

type Recorded = {
	readonly type: string;
	readonly name: string;
	readonly inputs: Record<string, unknown>;
};
const resources: Recorded[] = [];

pulumi.runtime.setMocks({
	newResource: (args) => {
		resources.push({ type: args.type, name: args.name, inputs: args.inputs });
		return {
			id: `${args.name}-id`,
			state: { ...args.inputs, stdout: '["0000_initial.sql"]' },
		};
	},
	call: (args) => args.inputs,
});

let scratch: string;
beforeAll(() => {
	scratch = mkdtempSync(join(tmpdir(), "telos-cp-"));
	for (const database of ["Shop", "Reports"])
		mkdirSync(join(scratch, "build", "databases", database, "migrations"), {
			recursive: true,
		});
	writeFileSync(
		join(
			scratch,
			"build",
			"databases",
			"Shop",
			"migrations",
			"0000_initial.sql",
		),
		"create table t (id int);",
	);
	mkdirSync(join(scratch, "stage"), { recursive: true });
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const value = <T>(output: pulumi.Output<T>) =>
	new Promise<T>((resolve) => output.apply(resolve));

const plan: DeploymentPlan = {
	version: 1,
	application: "shop",
	stage: "prod",
	catalogFingerprint: "cat",
	runtimes: [
		{
			name: "application",
			modules: ["shop"],
			entry: "runtimes/application/index.js",
			sha256: "abc",
			routes: [],
		},
	],
	databases: [{ name: "Shop", migrations: "databases/Shop/migrations" }],
	secrets: ["Hook"],
	webApps: [
		{
			name: "Shop",
			assets: "web/Shop",
			api: "/api",
			spa: true,
			runtime: "application",
		},
	],
};

/** Providers that record what they were asked for and answer with outputs. */
function fakeProviders() {
	const calls: {
		provider: string;
		kind: string;
		databases: string[];
		runtimes: string[];
		dependsOn: number;
		group?: string;
		own?: string[];
	}[] = [];
	const neon: Provider = {
		name: "neon",
		supports: ["database"],
		realize: (context) => {
			calls.push({
				provider: "neon",
				kind: context.kind,
				databases: Object.keys(context.realized.databases),
				runtimes: Object.keys(context.realized.runtimes),
				dependsOn: context.dependsOn.length,
				...(context.group ? { group: context.group } : {}),
				own: context.plan.databases.map((database) => database.name),
			});
			return {
				databases: {
					Shop: {
						url: pulumi.secret("postgres://pooled/shop"),
						directUrl: pulumi.secret("postgres://direct/shop"),
					},
				},
				details: { project: "proj-1" },
			};
		},
	};
	const aws: Provider = {
		name: "aws",
		supports: ["database", "runtime", "webApp"],
		realize: (context) => {
			calls.push({
				provider: "aws",
				kind: context.kind,
				databases: Object.keys(context.realized.databases),
				runtimes: Object.keys(context.realized.runtimes),
				dependsOn: context.dependsOn.length,
			});
			if (context.kind === "database") {
				calls[calls.length - 1] = {
					...(calls[calls.length - 1] as (typeof calls)[number]),
					...(context.group ? { group: context.group } : {}),
					own: context.plan.databases.map((database) => database.name),
				};
				return {
					databases: Object.fromEntries(
						context.plan.databases.map((database) => [
							database.name,
							{ url: pulumi.secret(`postgres://rds/${database.name}`) },
						]),
					),
					details: { region: "us-east-1" },
				};
			}
			if (context.kind === "runtime")
				return {
					runtimes: {
						application: { url: pulumi.output("https://api.example/") },
					},
					details: { region: "us-east-1" },
				};
			return {
				webApps: { Shop: { url: pulumi.output("https://web.example") } },
			};
		},
	};
	return { calls, neon, aws };
}

const shopConnection = {
	url: "postgres://pooled/shop",
	directUrl: "postgres://direct/shop",
};

describe("stageProgram", () => {
	it("creates no databases: it connects to the bound ones, migrates them, then realizes the application in phase order", async () => {
		const { calls, neon, aws } = fakeProviders();
		const outputs = await stageProgram({
			root: scratch,
			stage: "prod",
			plan,
			// A database placement left in an older config places nothing: databases are resources.
			entry: { provider: aws, services: { databases: { Shop: neon } } },
			databases: { Shop: shopConnection },
			buildDirectory: join(scratch, "build"),
			stageDirectory: join(scratch, "stage"),
			secrets: { Hook: "h" },
			readSecret: () => "",
			log: () => undefined,
		})();
		await settle();
		expect(calls).toEqual([
			{
				provider: "aws",
				kind: "runtime",
				databases: ["Shop"],
				runtimes: [],
				dependsOn: 1,
			},
			{
				provider: "aws",
				kind: "webApp",
				databases: ["Shop"],
				runtimes: ["application"],
				dependsOn: 0,
			},
		]);

		const [migrate] = resources.filter(
			(r) => r.type === "command:local:Command",
		);
		expect(migrate?.name).toBe("migrate-Shop");
		const environment = migrate?.inputs.environment as {
			value: Record<string, string>;
		};
		expect(environment.value.TELOS_DATABASE_URL).toBe("postgres://direct/shop");
		expect(environment.value.TELOS_MIGRATIONS).toBe(
			join(scratch, "build", "databases", "Shop", "migrations"),
		);
		expect(String(migrate?.inputs.create)).toContain("migrate.ts");
		expect(
			readFileSync(join(scratch, "stage", "migrate.ts"), "utf8"),
		).toContain("migrateDeployed");

		expect(
			await value(outputs[OUTPUT.databaseUrl("Shop")] as pulumi.Output<string>),
		).toBe("postgres://pooled/shop");
		expect(
			await pulumi.isSecret(
				outputs[OUTPUT.databaseUrl("Shop")] as pulumi.Output<string>,
			),
		).toBe(true);
		expect(
			await value(outputs[OUTPUT.migrated("Shop")] as pulumi.Output<string>),
		).toBe('["0000_initial.sql"]');
		expect(
			await value(
				outputs[OUTPUT.runtimeUrl("application")] as pulumi.Output<string>,
			),
		).toBe("https://api.example/");
		expect(
			await value(outputs[OUTPUT.webAppUrl("Shop")] as pulumi.Output<string>),
		).toBe("https://web.example");
		expect(outputs[OUTPUT.details("neon")]).toBeUndefined();
		expect(
			await value(outputs[OUTPUT.details("aws")] as pulumi.Output<object>),
		).toEqual({
			region: "us-east-1",
		});
	});

	it("hands every bound database to the runtime and waits on each migration", async () => {
		const { calls, aws } = fakeProviders();
		const two: DeploymentPlan = {
			...plan,
			databases: [
				...plan.databases,
				{ name: "Reports", migrations: "databases/Reports/migrations" },
			],
		};
		const outputs = await stageProgram({
			root: scratch,
			stage: "prod",
			plan: two,
			entry: { provider: aws },
			databases: {
				Shop: shopConnection,
				// No separate direct URL: migrations use the one there is.
				Reports: { url: "postgres://rds/Reports" },
			},
			buildDirectory: join(scratch, "build"),
			stageDirectory: join(scratch, "stage"),
			secrets: { Hook: "h" },
			readSecret: () => "",
			log: () => undefined,
		})();
		await settle();
		expect(calls[0]).toMatchObject({
			kind: "runtime",
			databases: ["Shop", "Reports"],
			dependsOn: 2,
		});
		const migrate = resources
			.filter((r) => r.type === "command:local:Command")
			.find((r) => r.name === "migrate-Reports");
		expect(
			(migrate?.inputs.environment as { value: Record<string, string> }).value
				.TELOS_DATABASE_URL,
		).toBe("postgres://rds/Reports");
		expect(
			await value(
				outputs[OUTPUT.databaseUrl("Reports")] as pulumi.Output<string>,
			),
		).toBe("postgres://rds/Reports");
	});

	it("refuses a declared database with no resource bound to it", async () => {
		const { aws } = fakeProviders();
		await expect(
			stageProgram({
				root: scratch,
				stage: "prod",
				plan,
				entry: { provider: aws },
				databases: {},
				buildDirectory: join(scratch, "build"),
				stageDirectory: join(scratch, "stage"),
				secrets: {},
				readSecret: () => "",
				log: () => undefined,
			})(),
		).rejects.toThrow(/Database "Shop" has no resource bound to it/u);
	});

	it("refuses a provider that realizes a kind without returning what the next phase needs", async () => {
		const broken: Provider = {
			name: "broken",
			supports: ["database", "runtime", "webApp"],
			realize: () => ({}),
		};
		await expect(
			stageProgram({
				root: scratch,
				stage: "prod",
				plan,
				entry: { provider: broken },
				databases: { Shop: shopConnection },
				buildDirectory: join(scratch, "build"),
				stageDirectory: join(scratch, "stage"),
				secrets: {},
				readSecret: () => "",
				log: () => undefined,
			})(),
		).rejects.toThrow(
			/realized runtime "application" without returning its URL/u,
		);
	});
});
