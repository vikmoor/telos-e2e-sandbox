import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as awsSdk from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realizeDatabases, realizeRuntime, realizeWebApp } from "./program.ts";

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
			state: {
				...args.inputs,
				arn: `arn:aws:mock:${args.name}`,
				name: args.name,
				functionUrl: "https://abc123.lambda-url.us-east-1.on.aws/",
				domainName: "d111.cloudfront.net",
				bucketRegionalDomainName: "bucket.s3.us-east-1.amazonaws.com",
				address: "db.example.rds.amazonaws.com",
				port: 5432,
				result: "generated-password",
			},
		};
	},
	call: (args) => args.inputs,
});

let scratch: string;
beforeAll(() => {
	scratch = mkdtempSync(join(tmpdir(), "telos-aws-"));
	mkdirSync(join(scratch, "lambda"));
	writeFileSync(
		join(scratch, "lambda", "index.mjs"),
		"export const handler = () => {};",
	);
	mkdirSync(join(scratch, "web", "assets"), { recursive: true });
	writeFileSync(join(scratch, "web", "index.html"), "<html></html>");
	writeFileSync(join(scratch, "web", "assets", "app.js"), "console.log(1)");
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const value = <T>(output: pulumi.Output<T>) =>
	new Promise<T>((resolve) => output.apply(resolve));
const ofType = (type: string) =>
	resources.filter((resource) => resource.type === type);
const scope = () => ({
	prefix: "shop-prod",
	provider: new awsSdk.Provider("shop-prod-aws", { region: "us-east-1" }),
});

describe("aws realizers", () => {
	it("realizes a database as a public RDS instance with a generated password and returns its URL", async () => {
		const databases = realizeDatabases(
			scope(),
			{ application: "shop", stage: "prod" },
			[{ name: "Shop" }],
		);
		await settle();
		const [instance] = ofType("aws:rds/instance:Instance");
		expect(ofType("aws:rds/instance:Instance")).toHaveLength(1);
		expect(instance?.inputs).toMatchObject({
			engine: "postgres",
			instanceClass: "db.t4g.micro",
			dbName: "shop",
			username: "telos",
			publiclyAccessible: true,
			skipFinalSnapshot: true,
		});
		expect(ofType("random:index/randomPassword:RandomPassword")).toHaveLength(
			1,
		);
		expect(
			ofType("aws:ec2/securityGroup:SecurityGroup")[0]?.inputs.ingress,
		).toEqual([
			{
				protocol: "tcp",
				fromPort: 5432,
				toPort: 5432,
				cidrBlocks: ["0.0.0.0/0"],
			},
		]);
		const binding = databases.Shop;
		expect(binding).toBeDefined();
		if (!binding) return;
		expect(await value(binding.url)).toBe(
			"postgres://telos:generated-password@db.example.rds.amazonaws.com:5432/shop?sslmode=no-verify",
		);
		expect(await pulumi.isSecret(binding.url)).toBe(true);
	});

	it("realizes a runtime as a Lambda whose bindings carry every database URL it was given", async () => {
		const runtime = realizeRuntime(scope(), {
			name: "application",
			lambdaDirectory: join(scratch, "lambda"),
			secrets: { Hook: "h" },
			databases: {
				Shop: { url: pulumi.output("postgres://rds/shop") },
				Legacy: { url: pulumi.secret("postgres://byo") },
			},
			memoryMb: 512,
			dependsOn: [],
		});
		await settle();
		const [fn] = ofType("aws:lambda/function:Function");
		expect(fn?.inputs.runtime).toBe("nodejs22.x");
		expect(fn?.inputs.handler).toBe("index.handler");
		// Pulumi serializes a secret input as an envelope whose plaintext sits under `value`.
		const environment = fn?.inputs.environment as {
			value: { variables: Record<string, unknown> };
		};
		expect(Object.keys(environment)).toContain("value");
		const bindings = JSON.parse(
			String(environment.value.variables.TELOS_BINDINGS),
		) as {
			databases: Record<string, { url: string }>;
			secrets: Record<string, string>;
		};
		expect(bindings.secrets).toEqual({ Hook: "h" });
		expect(bindings.databases).toEqual({
			Shop: { url: "postgres://rds/shop" },
			Legacy: { url: "postgres://byo" },
		});
		expect(
			ofType("aws:lambda/functionUrl:FunctionUrl")[0]?.inputs.authorizationType,
		).toBe("NONE");
		expect(ofType("aws:lambda/permission:Permission")[0]?.inputs.action).toBe(
			"lambda:InvokeFunctionUrl",
		);
		expect(await value(runtime.url)).toBe(
			"https://abc123.lambda-url.us-east-1.on.aws/",
		);
	});

	it("realizes a web app in S3 behind CloudFront routing the API prefix to the runtime it was given", async () => {
		const webApp = realizeWebApp(scope(), {
			name: "Shop",
			assetsDirectory: join(scratch, "web"),
			api: "/api",
			spa: true,
			apiUrl: pulumi.output("https://elsewhere.example.com/"),
		});
		await settle();
		const objects = ofType("aws:s3/bucketObject:BucketObject");
		expect(objects.map((object) => object.inputs.key).sort()).toEqual([
			"assets/app.js",
			"index.html",
		]);
		expect(
			objects.find((object) => object.inputs.key === "index.html")?.inputs
				.cacheControl,
		).toBe("no-cache");
		const [cdn] = ofType("aws:cloudfront/distribution:Distribution");
		expect(cdn?.inputs.waitForDeployment).toBe(false);
		const origins = cdn?.inputs.origins as {
			originId: string;
			domainName: string;
		}[];
		expect(
			origins.find((origin) => origin.originId === "api")?.domainName,
		).toBe("elsewhere.example.com");
		const behaviors = cdn?.inputs.orderedCacheBehaviors as {
			pathPattern: string;
			targetOriginId: string;
		}[];
		expect(
			behaviors.map((behavior) => [
				behavior.pathPattern,
				behavior.targetOriginId,
			]),
		).toEqual([["/api/*", "api"]]);
		expect(
			(cdn?.inputs.customErrorResponses as { errorCode: number }[]).map(
				(response) => response.errorCode,
			),
		).toEqual([403, 404]);
		expect(
			ofType("aws:cloudfront/function:Function")[0]?.inputs.code,
		).toContain('"/api"');
		expect(await value(webApp.url)).toBe("https://d111.cloudfront.net");
	});
});

it("schedules the console worker with a restricted invocation permission and no secret in the event", async () => {
	realizeRuntime(
		{ ...scope(), prefix: "console" },
		{
			name: "worker",
			lambdaDirectory: join(scratch, "lambda"),
			secrets: { ConsoleSessionKey: "private-key" },
			databases: {},
			memoryMb: 512,
			dependsOn: [],
			timeoutSeconds: 120,
			schedule: {
				expression: "rate(1 minute)",
				path: "/internal/reconcile",
				secret: "ConsoleSessionKey",
			},
		},
	);
	await settle();
	const rule = ofType("aws:cloudwatch/eventRule:EventRule").find((r) =>
		r.name.includes("console"),
	);
	expect(rule?.inputs.scheduleExpression).toBe("rate(1 minute)");
	const target = ofType("aws:cloudwatch/eventTarget:EventTarget").find((r) =>
		r.name.includes("console"),
	);
	expect(JSON.parse(String(target?.inputs.input))).toEqual({
		source: "telos.schedule",
		path: "/internal/reconcile",
		secret: "ConsoleSessionKey",
	});
	expect(JSON.stringify(target)).not.toContain("private-key");
	const permission = ofType("aws:lambda/permission:Permission").find((r) =>
		r.name.includes("schedule-invoke"),
	);
	expect(permission?.inputs).toMatchObject({
		principal: "events.amazonaws.com",
		sourceArn: "arn:aws:mock:console-worker-schedule",
	});
	expect(
		ofType("aws:lambda/function:Function").find(
			(r) => r.name === "console-worker",
		)?.inputs.timeout,
	).toBe(120);
});

it("provisions an IAM-scoped background worker schedule and exposes its operator binding", async () => {
	const runtime = realizeRuntime(
		{ prefix: "jobs-test", provider: scope().provider },
		{
			name: "worker",
			lambdaDirectory: join(scratch, "lambda"),
			secrets: {},
			databases: {},
			memoryMb: 512,
			dependsOn: [],
			background: true,
		},
	);
	expect(await value(runtime.functionName)).toBe("jobs-test-worker");
	await settle();
	expect(
		resources.find((r) => r.name === "jobs-test-worker-jobs")?.inputs
			.scheduleExpression,
	).toBe("rate(1 minute)");
	expect(
		resources.find((r) => r.name === "jobs-test-worker-jobs-invoke")?.inputs,
	).toMatchObject({
		action: "lambda:InvokeFunction",
		principal: "events.amazonaws.com",
		sourceArn: "arn:aws:mock:jobs-test-worker-jobs",
	});
	expect(
		resources.find((r) => r.name === "jobs-test-worker-jobs-target")?.inputs
			.input,
	).toBe(JSON.stringify({ source: "telos.jobs" }));
});

it("names each runtime of a split application, lets it invoke the others, and tells it where they are", async () => {
	const target = { prefix: "notes-dev", provider: scope().provider };
	for (const name of ["notes", "stats"])
		realizeRuntime(target, {
			name,
			peers: ["notes", "stats"],
			lambdaDirectory: join(scratch, "lambda"),
			secrets: {},
			databases: {},
			memoryMb: 512,
			dependsOn: [],
		});
	await settle();
	const stats = resources.find(
		(r) =>
			r.type === "aws:lambda/function:Function" && r.name === "notes-dev-stats",
	);
	// A fixed function name, so the other runtime can name it before it exists.
	expect(stats?.inputs.name).toBe("notes-dev-stats");
	expect(
		// The environment holds a secret, so Pulumi wraps it: the plain values sit under `value`.
		(
			stats?.inputs.environment as {
				value: { variables: Record<string, string> };
			}
		).value.variables.TELOS_REMOTES,
	).toBe(JSON.stringify({ notes: "notes-dev-notes" }));
	// Each runtime has its own role, allowed to invoke only its peers.
	expect(
		resources.filter((r) => r.name.startsWith("notes-dev-lambda-role")),
	).toHaveLength(2);
	const policy = resources.find(
		(r) => r.name === "notes-dev-lambda-policy-stats",
	);
	expect(JSON.parse(policy?.inputs.policy as string).Statement).toEqual([
		{
			Effect: "Allow",
			Action: "lambda:InvokeFunction",
			Resource: ["arn:aws:lambda:*:*:function:notes-dev-notes"],
		},
	]);
});

it("keeps a single runtime's resource names and gives it no peers", async () => {
	realizeRuntime(
		{ prefix: "solo-dev", provider: scope().provider },
		{
			name: "application",
			lambdaDirectory: join(scratch, "lambda"),
			secrets: {},
			databases: {},
			memoryMb: 512,
			dependsOn: [],
		},
	);
	await settle();
	expect(resources.some((r) => r.name === "solo-dev-lambda-role")).toBe(true);
	const fn = resources.find((r) => r.name === "solo-dev-application");
	expect(fn?.inputs.name).toBeUndefined();
	expect(
		(fn?.inputs.environment as { value: { variables: Record<string, string> } })
			.value.variables.TELOS_REMOTES,
	).toBeUndefined();
	expect(resources.some((r) => r.name === "solo-dev-lambda-policy")).toBe(
		false,
	);
});
