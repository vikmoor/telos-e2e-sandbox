import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as awsSdk from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realizeFileStorage } from "./files.ts";
import {
	bucketStatements,
	realizeBuckets,
	realizeDatabases,
	realizeRuntime,
	realizeWebApp,
} from "./program.ts";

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
				arn:
					args.type === "aws:scheduler/scheduleGroup:ScheduleGroup"
						? `arn:aws:scheduler:us-east-1:123456789012:schedule-group/${String(args.inputs.name ?? args.name)}`
						: `arn:aws:mock:${args.name}`,
				name: args.inputs.name ?? args.name,
				url: `https://sqs.us-east-1.amazonaws.com/123456789012/${args.name}`,
				functionUrl: "https://abc123.lambda-url.us-east-1.on.aws/",
				domainName: "d111.cloudfront.net",
				bucket: args.inputs.bucket ?? args.name,
				bucketRegionalDomainName: "bucket.s3.us-east-1.amazonaws.com",
				address: "db.example.rds.amazonaws.com",
				port: 5432,
				result: "generated-password",
			},
		};
	},
	call: (args) => {
		if (args.token.includes("getCallerIdentity"))
			return { accountId: "123456789012" };
		if (args.token.includes("getPartition")) return { partition: "aws" };
		return args.inputs;
	},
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
		expect(cdn?.inputs.customErrorResponses).toEqual([]);
		const defaultBehavior = cdn?.inputs.defaultCacheBehavior as {
			functionAssociations?: { eventType: string }[];
		};
		expect(defaultBehavior.functionAssociations).toHaveLength(1);
		expect(defaultBehavior.functionAssociations?.[0]?.eventType).toBe(
			"viewer-request",
		);
		const cfFunctions = ofType("aws:cloudfront/function:Function");
		expect(
			cfFunctions.some((fn) => String(fn.inputs.code).includes('"/api"')),
		).toBe(true);
		expect(
			cfFunctions.some((fn) =>
				String(fn.inputs.code).includes('"/index.html"'),
			),
		).toBe(true);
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
			scheduleEnvironment: "production",
		},
	);
	expect(await value(runtime.functionName)).toBe("jobs-test-worker");
	await settle();
	const fn = resources.find((r) => r.name === "jobs-test-worker");
	const environment = fn?.inputs.environment as {
		value: { variables: Record<string, string> };
	};
	expect(
		JSON.parse(environment.value.variables.TELOS_BINDINGS ?? "{}"),
	).toMatchObject({
		scheduleEnvironment: "production",
	});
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

it("combines event infrastructure and both kinds of private storage in one runtime", async () => {
	const consoleScope = { prefix: "console-prod", provider: scope().provider };
	const files = realizeFileStorage(consoleScope, []);
	const runtime = realizeRuntime(consoleScope, {
		name: "application",
		lambdaDirectory: join(scratch, "lambda"),
		secrets: { ConsoleSessionKey: "private-key" },
		databases: {},
		memoryMb: 1024,
		timeoutSeconds: 120,
		dependsOn: files.resources,
		buckets: realizeBuckets(consoleScope, "us-east-1", [{ name: "Archive" }]),
		fileBucket: files.bucket,
		fileIam: files.iam,
		schedule: {
			expression: "rate(1 hour)",
			path: "/internal/reconcile",
			secret: "ConsoleSessionKey",
		},
		eventQueue: {
			path: "/internal/events",
			secret: "ConsoleSessionKey",
			scheduler: true,
			codebuildProjectPrefix: "telos-executor-",
		},
	});
	await settle();

	const queue = resources.find(
		(r) =>
			r.type === "aws:sqs/queue:Queue" &&
			r.name === "console-prod-application-reconcile",
	);
	const dlq = resources.find(
		(r) =>
			r.type === "aws:sqs/queue:Queue" &&
			r.name === "console-prod-application-reconcile-dlq",
	);
	expect(queue?.inputs.visibilityTimeoutSeconds).toBe(300);
	expect(dlq).toBeDefined();
	expect(JSON.parse(String(queue?.inputs.redrivePolicy))).toEqual({
		deadLetterTargetArn: "arn:aws:mock:console-prod-application-reconcile-dlq",
		maxReceiveCount: 5,
	});

	const esm = resources.find(
		(r) =>
			r.type === "aws:lambda/eventSourceMapping:EventSourceMapping" &&
			r.name === "console-prod-application-reconcile-trigger",
	);
	expect(esm?.inputs).toMatchObject({
		eventSourceArn: "arn:aws:mock:console-prod-application-reconcile",
		batchSize: 10,
		maximumBatchingWindowInSeconds: 1,
		functionResponseTypes: ["ReportBatchItemFailures"],
		scalingConfig: { maximumConcurrency: 10 },
	});

	const group = resources.find(
		(r) =>
			r.type === "aws:scheduler/scheduleGroup:ScheduleGroup" &&
			r.name === "console-prod-application-schedules",
	);
	expect(group?.inputs.name).toBe("console-prod-application-reconcile");

	const codebuildRule = resources.find(
		(r) =>
			r.type === "aws:cloudwatch/eventRule:EventRule" &&
			r.name === "console-prod-application-codebuild",
	);
	expect(JSON.parse(String(codebuildRule?.inputs.eventPattern))).toEqual({
		source: ["aws.codebuild"],
		"detail-type": ["CodeBuild Build State Change"],
		detail: {
			"build-status": ["SUCCEEDED", "FAILED", "FAULT", "STOPPED", "TIMED_OUT"],
			"project-name": [{ prefix: "telos-executor-" }],
		},
	});
	const bus = resources.find(
		(r) =>
			r.type === "aws:cloudwatch/eventBus:EventBus" &&
			r.name === "console-prod-application-events",
	);
	expect(bus).toBeDefined();

	const queuePolicy = resources.find(
		(r) =>
			r.type === "aws:sqs/queuePolicy:QueuePolicy" &&
			r.name === "console-prod-application-reconcile-policy",
	);
	expect(
		JSON.parse(String(queuePolicy?.inputs.policy)).Statement[0],
	).toMatchObject({
		Principal: { Service: "events.amazonaws.com" },
		Action: "sqs:SendMessage",
		Condition: {
			ArnEquals: {
				"aws:SourceArn": [
					"arn:aws:mock:console-prod-application-codebuild",
					"arn:aws:mock:console-prod-application-codebuild-bus",
				],
			},
		},
	});

	const lambdaPolicy = resources.find(
		(r) =>
			r.type === "aws:iam/rolePolicy:RolePolicy" &&
			r.name === "console-prod-lambda-policy",
	);
	const statements = JSON.parse(String(lambdaPolicy?.inputs.policy))
		.Statement as {
		Sid: string;
		Action: string[];
		Resource: unknown;
	}[];
	expect(statements.flatMap(({ Sid }) => (Sid ? [Sid] : []))).toEqual([
		"ReconcileQueueAccess",
		"ReconcileOneTimeSchedules",
		"PassReconcileSchedulerRole",
		"ManageCodeBuildEventBusPermissions",
	]);
	expect(
		statements.find((s) => s.Sid === "ReconcileOneTimeSchedules")?.Resource,
	).toEqual([
		"arn:aws:scheduler:us-east-1:123456789012:schedule-group/console-prod-application-reconcile",
		"arn:aws:scheduler:us-east-1:123456789012:schedule/console-prod-application-reconcile/*",
	]);

	expect(statements).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
				Resource: "arn:aws:mock:console-prod-files/*",
			}),
			expect.objectContaining({
				Resource: ["arn:aws:s3:::console-prod-bucket-archive/*"],
			}),
		]),
	);
	const fn = resources.find(
		(r) =>
			r.type === "aws:lambda/function:Function" &&
			r.name === "console-prod-application",
	);
	const vars = (
		fn?.inputs.environment as { value: { variables: Record<string, string> } }
	).value.variables;
	expect(vars).toMatchObject({
		TELOS_FILE_BUCKET: "console-prod-files-id",
		TELOS_RECONCILE_QUEUE_URL:
			"https://sqs.us-east-1.amazonaws.com/123456789012/console-prod-application-reconcile",
		TELOS_RECONCILE_QUEUE_ARN:
			"arn:aws:mock:console-prod-application-reconcile",
		TELOS_RECONCILE_SCHEDULE_GROUP: "console-prod-application-reconcile",
		TELOS_RECONCILE_SCHEDULER_ROLE_ARN:
			"arn:aws:mock:console-prod-application-scheduler-role",
		TELOS_CODEBUILD_EVENT_BUS_ARN:
			"arn:aws:mock:console-prod-application-events",
		TELOS_CODEBUILD_EVENT_BUS_NAME: "console-prod-application-events",
	});
	expect(runtime.details?.reconcileQueueUrl).toBeDefined();
	expect(runtime.details?.codebuildEventBusArn).toBeDefined();

	const hourlyRule = resources.find(
		(r) =>
			r.type === "aws:cloudwatch/eventRule:EventRule" &&
			r.name === "console-prod-application-schedule",
	);
	expect(hourlyRule?.inputs.scheduleExpression).toBe("rate(1 hour)");
});

it("provisions a private project bucket and puts only bound bucket permissions on Lambda", async () => {
	const buckets = realizeBuckets(scope(), "us-east-1", [
		{ name: "Attachments" },
	]);
	const binding = buckets.Attachments;
	if (!binding) throw new Error("Missing S3 binding.");
	expect(await value(binding)).toEqual({
		kind: "s3",
		bucket: "shop-prod-bucket-attachments",
		region: "us-east-1",
		accountId: "123456789012",
	});
	const bucket = resources.find(
		({ name }) => name === "shop-prod-bucket-attachments",
	);
	expect(bucket?.inputs).toMatchObject({ forceDestroy: false });
	const privateAccess = resources.find(
		({ name }) => name === "shop-prod-bucket-attachments-private",
	);
	expect(privateAccess?.inputs).toMatchObject({
		blockPublicAcls: true,
		blockPublicPolicy: true,
		ignorePublicAcls: true,
		restrictPublicBuckets: true,
	});
	const runtime = realizeRuntime(
		{ ...scope(), prefix: "shop-data" },
		{
			name: "application",
			lambdaDirectory: join(scratch, "lambda"),
			secrets: {},
			databases: {},
			buckets,
			caches: {
				Sessions: pulumi.secret({
					kind: "upstash",
					url: "https://cache.upstash.io",
					token: "runtime-token",
				} as const),
			},
			memoryMb: 512,
			dependsOn: [],
		},
	);
	await value(runtime.url);
	const role = resources.find(({ name }) => name === "shop-data-lambda-policy");
	expect(JSON.parse(String(role?.inputs.policy))).toMatchObject({
		Statement: [
			{
				Action: "s3:ListBucket",
				Resource: ["arn:aws:s3:::shop-prod-bucket-attachments"],
			},
			{
				Action: [
					"s3:GetObject",
					"s3:PutObject",
					"s3:DeleteObject",
					"s3:AbortMultipartUpload",
				],
				Resource: ["arn:aws:s3:::shop-prod-bucket-attachments/*"],
			},
		],
	});
	const fn = resources.find(({ name }) => name === "shop-data-application");
	const environment = fn?.inputs.environment as {
		value: { variables: { TELOS_BINDINGS: string } };
	};
	expect(JSON.parse(environment.value.variables.TELOS_BINDINGS)).toMatchObject({
		buckets: {
			Attachments: {
				kind: "s3",
				bucket: "shop-prod-bucket-attachments",
				region: "us-east-1",
			},
		},
		caches: {
			Sessions: {
				kind: "upstash",
				url: "https://cache.upstash.io",
				token: "runtime-token",
			},
		},
	});
	expect(() =>
		bucketStatements(
			[
				{
					kind: "s3",
					bucket: "outside",
					region: "us-east-1",
					accountId: "000000000000",
				},
			],
			"123456789012",
			"aws",
		),
	).toThrow(/same AWS account/u);
});

it("removes uploaded objects when destroying a preview-owned bucket", async () => {
	const buckets = realizeBuckets(
		scope(),
		"us-east-1",
		[{ name: "PreviewUploads" }],
		true,
	);
	const binding = buckets.PreviewUploads;
	if (!binding) throw new Error("Missing preview S3 binding.");
	await value(binding);
	const bucket = resources.find(
		({ name }) => name === "shop-prod-bucket-previewuploads",
	);
	expect(bucket?.inputs.forceDestroy).toBe(true);
});
