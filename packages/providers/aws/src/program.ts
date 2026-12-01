import { readdirSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import type {
	BucketAccess,
	DatabaseOutputs,
	RealizedOutputs,
} from "telos/platform";
import type { AwsEventQueue, AwsSchedule } from "./index.ts";

/** Shared by every realizer: the stage's name prefix and the AWS provider resource to create under. */
export type AwsScope = {
	readonly prefix: string;
	readonly provider: aws.Provider;
};

export const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".map": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".txt": "text/plain; charset=utf-8",
};

/** AWS managed cache and origin-request policy ids. */
export const CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
export const CACHING_OPTIMIZED = "658327ea-f89d-4fab-a63d-7e88639e58f6";
export const ALL_VIEWER_EXCEPT_HOST = "b689b0a8-53d0-40ab-baf2-68738e2966ac";

export function walk(directory: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(directory)) {
		const path = join(directory, entry);
		if (statSync(path).isDirectory()) out.push(...walk(path));
		else out.push(path);
	}
	return out;
}

/** An RDS Postgres per database: db.t4g.micro, public, generated password. */
export function realizeDatabases(
	scope: AwsScope,
	inputs: { readonly application: string; readonly stage: string },
	databases: readonly { readonly name: string }[],
): Record<string, DatabaseOutputs> {
	const options = { provider: scope.provider };
	const realized: Record<string, DatabaseOutputs> = {};
	for (const database of databases) {
		const id = `${scope.prefix}-${database.name.toLowerCase()}`;
		const password = new random.RandomPassword(`${id}-password`, {
			length: 32,
			special: false,
		});
		const group = new aws.ec2.SecurityGroup(
			`${id}-db-sg`,
			{
				description: `telos ${inputs.application} ${inputs.stage} ${database.name}`,
				ingress: [
					{
						protocol: "tcp",
						fromPort: 5432,
						toPort: 5432,
						cidrBlocks: ["0.0.0.0/0"],
					},
				],
				egress: [
					{ protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"] },
				],
			},
			options,
		);
		const instance = new aws.rds.Instance(
			`${id}-db`,
			{
				engine: "postgres",
				engineVersion: "16",
				instanceClass: "db.t4g.micro",
				allocatedStorage: 20,
				storageType: "gp3",
				dbName: database.name.toLowerCase(),
				username: "telos",
				password: password.result,
				publiclyAccessible: true,
				vpcSecurityGroupIds: [group.id],
				skipFinalSnapshot: true,
				deletionProtection: false,
				backupRetentionPeriod: 1,
				applyImmediately: true,
			},
			options,
		);
		realized[database.name] = {
			url: pulumi.secret(
				pulumi
					.all([
						instance.address,
						instance.port,
						password.result,
						instance.dbName,
					])
					.apply(
						([address, port, secret, name]) =>
							`postgres://telos:${encodeURIComponent(secret)}@${address}:${port}/${name}?sslmode=no-verify`,
					),
			),
		};
	}
	return realized;
}

/** Access stays private even if teardown fails because the bucket has objects. */
export function realizeBuckets(
	scope: AwsScope,
	region: string,
	names: readonly { readonly name: string }[],
	previewOwned = false,
): Readonly<Record<string, pulumi.Output<BucketAccess>>> {
	const accountId = aws.getCallerIdentityOutput(
		{},
		{ provider: scope.provider },
	).accountId;
	return Object.fromEntries(
		names.map(({ name }) => {
			const id = `${scope.prefix}-bucket-${name}`.toLowerCase();
			const bucket = new aws.s3.BucketV2(
				id,
				{ forceDestroy: previewOwned },
				{ provider: scope.provider },
			);
			const privateAccess = new aws.s3.BucketPublicAccessBlock(
				`${id}-private`,
				{
					bucket: bucket.id,
					blockPublicAcls: true,
					blockPublicPolicy: true,
					ignorePublicAcls: true,
					restrictPublicBuckets: true,
				},
				{ provider: scope.provider, retainOnDelete: true },
			);
			const access = pulumi
				.all([bucket.bucket, accountId, privateAccess.id])
				.apply(
					([bucket, accountId]): BucketAccess => ({
						kind: "s3",
						bucket,
						region,
						accountId,
					}),
				);
			return [name, access];
		}),
	);
}

/** The SDK lists keys on the bucket and reads or writes individual objects. */
export function bucketStatements(
	buckets: readonly BucketAccess[],
	accountId: string,
	partition: string,
): object[] {
	const names = new Set<string>();
	for (const bucket of buckets) {
		if (bucket.accountId !== accountId) {
			throw new Error(
				`S3 bucket "${bucket.bucket}" must be in the same AWS account as its Lambda runtime.`,
			);
		}
		names.add(`arn:${partition}:s3:::${bucket.bucket}`);
	}
	return [
		{ Effect: "Allow", Action: "s3:ListBucket", Resource: [...names] },
		{
			Effect: "Allow",
			Action: [
				"s3:GetObject",
				"s3:PutObject",
				"s3:DeleteObject",
				"s3:AbortMultipartUpload",
			],
			Resource: [...names].map((arn) => `${arn}/*`),
		},
	];
}

export type RuntimeInputs = {
	readonly schedule?: AwsSchedule;
	readonly eventQueue?: AwsEventQueue;
	readonly background?: boolean;
	readonly scheduleEnvironment?: string;
	readonly timeoutSeconds?: number;
	readonly name: string;
	/** Directory holding index.mjs with the Lambda handler. */
	readonly lambdaDirectory: string;
	/** Secret values by name for the runtime's bindings. */
	readonly secrets: Readonly<Record<string, string>>;
	/** Every database the app declares, wherever it was realized. */
	readonly databases: RealizedOutputs["databases"];
	readonly buckets?: RealizedOutputs["buckets"];
	readonly caches?: RealizedOutputs["caches"];
	readonly memoryMb: number;
	readonly dependsOn: readonly pulumi.Resource[];
	readonly environment?: Readonly<Record<string, string>>;
	readonly fileBucket?: pulumi.Output<string>;
	readonly fileIam?: pulumi.Output<object[]>;
	readonly iamStatements?: readonly object[];
	/** Every runtime of a split application, this one included. Each can invoke the others. */
	readonly peers?: readonly string[];
};

/** The Lambda function name of one runtime of a split application: fixed, so the others can name it before it exists. */
export function runtimeFunctionName(prefix: string, runtime: string): string {
	return `${prefix}-${runtime}`.slice(0, 64);
}

/** One runtime as a Lambda behind a public function URL, with TELOS_BINDINGS in its environment. */
export function realizeRuntime(
	scope: AwsScope,
	inputs: RuntimeInputs,
): {
	readonly url: pulumi.Output<string>;
	readonly functionName: pulumi.Output<string>;
	readonly functionArn: pulumi.Output<string>;
	readonly details?: Readonly<Record<string, pulumi.Input<string>>>;
} {
	const options = { provider: scope.provider };
	const others = (inputs.peers ?? []).filter((peer) => peer !== inputs.name);
	// A single runtime keeps the resource names it always had.
	const part = others.length > 0 ? `-${inputs.name}` : "";
	const staticStatements: object[] = [
		...(inputs.iamStatements ?? []),
		...(others.length > 0
			? [
					{
						Effect: "Allow",
						Action: "lambda:InvokeFunction",
						Resource: others.map(
							(peer) =>
								`arn:aws:lambda:*:*:function:${runtimeFunctionName(scope.prefix, peer)}`,
						),
					},
				]
			: []),
	];
	const eventInfra = inputs.eventQueue
		? realizeEventQueue(
				scope,
				inputs.name,
				inputs.eventQueue,
				inputs.timeoutSeconds,
			)
		: undefined;
	const role = new aws.iam.Role(
		`${scope.prefix}-lambda-role${part}`,
		{
			assumeRolePolicy: JSON.stringify({
				Version: "2012-10-17",
				Statement: [
					{
						Effect: "Allow",
						Principal: { Service: "lambda.amazonaws.com" },
						Action: "sts:AssumeRole",
					},
				],
			}),
		},
		options,
	);
	new aws.iam.RolePolicyAttachment(
		`${scope.prefix}-lambda-logs${part}`,
		{
			role: role.name,
			policyArn:
				"arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
		},
		options,
	);
	const buckets = inputs.buckets ?? {};
	const caches = inputs.caches ?? {};
	const hasBuckets = Object.keys(buckets).length > 0;
	const bucketPolicy = hasBuckets
		? pulumi
				.output({
					buckets: pulumi.all(Object.values(buckets)),
					accountId: aws.getCallerIdentityOutput({}, options).accountId,
					partition: aws.getPartitionOutput({}, options).partition,
				})
				.apply(({ buckets, accountId, partition }) =>
					bucketStatements(buckets, accountId, partition),
				)
		: pulumi.output<object[]>([]);
	let rolePolicy: aws.iam.RolePolicy | undefined;
	if (
		eventInfra ||
		inputs.fileIam ||
		hasBuckets ||
		staticStatements.length > 0
	) {
		rolePolicy = new aws.iam.RolePolicy(
			`${scope.prefix}-lambda-policy${part}`,
			{
				role: role.id,
				policy: pulumi
					.all([
						bucketPolicy,
						inputs.fileIam ?? [],
						eventInfra?.iamStatements ?? pulumi.output<object[]>([]),
					])
					.apply(([s3, files, events]) =>
						JSON.stringify({
							Version: "2012-10-17",
							Statement: [...staticStatements, ...events, ...s3, ...files],
						}),
					),
			},
			options,
		);
	}
	const urls = Object.fromEntries(
		Object.entries(inputs.databases).map(([name, binding]) => [
			name,
			binding.url,
		]),
	);
	const bindings = pulumi.secret(
		pulumi
			.output({ urls, buckets, caches })
			.apply(({ urls: resolved, buckets, caches }) =>
				JSON.stringify({
					...(inputs.scheduleEnvironment
						? { scheduleEnvironment: inputs.scheduleEnvironment }
						: {}),
					databases: Object.fromEntries(
						Object.entries(resolved).map(([name, url]) => [name, { url }]),
					),
					...(Object.keys(buckets).length
						? {
								buckets: Object.fromEntries(
									Object.entries(buckets).map(
										([name, { kind, bucket, region }]) => [
											name,
											{ kind, bucket, region },
										],
									),
								),
							}
						: {}),
					...(Object.keys(caches).length ? { caches } : {}),
					secrets: inputs.secrets,
				}),
			),
	);
	const fn = new aws.lambda.Function(
		`${scope.prefix}-${inputs.name}`,
		{
			...(others.length > 0
				? { name: runtimeFunctionName(scope.prefix, inputs.name) }
				: {}),
			runtime: "nodejs22.x",
			handler: "index.handler",
			role: role.arn,
			code: new pulumi.asset.FileArchive(inputs.lambdaDirectory),
			memorySize: inputs.memoryMb,
			timeout: inputs.timeoutSeconds ?? 30,
			environment: {
				variables: {
					...inputs.environment,
					...(eventInfra ? eventInfra.environment : {}),
					TELOS_BINDINGS: bindings,
					...(inputs.fileBucket
						? { TELOS_FILE_BUCKET: inputs.fileBucket, TELOS_FILE_DIRECTORY: "" }
						: {}),
					...(others.length > 0
						? {
								TELOS_REMOTES: JSON.stringify(
									Object.fromEntries(
										others.map((peer) => [
											peer,
											runtimeFunctionName(scope.prefix, peer),
										]),
									),
								),
							}
						: {}),
				},
			},
		},
		{ ...options, dependsOn: [...inputs.dependsOn] },
	);
	const url = new aws.lambda.FunctionUrl(
		`${scope.prefix}-${inputs.name}-url`,
		{
			functionName: fn.name,
			authorizationType: "NONE",
			invokeMode: "BUFFERED",
		},
		options,
	);
	// After the URL: both calls update the function, and AWS rejects them when they overlap.
	new aws.lambda.Permission(
		`${scope.prefix}-${inputs.name}-url-public`,
		{
			action: "lambda:InvokeFunctionUrl",
			function: fn.name,
			principal: "*",
			functionUrlAuthType: "NONE",
		},
		{ ...options, dependsOn: [url] },
	);
	if (eventInfra && inputs.eventQueue) {
		new aws.lambda.EventSourceMapping(
			`${scope.prefix}-${inputs.name}-reconcile-trigger`,
			{
				eventSourceArn: eventInfra.queue.arn,
				functionName: fn.arn,
				batchSize: inputs.eventQueue.batchSize ?? 10,
				maximumBatchingWindowInSeconds:
					inputs.eventQueue.batchingWindowSeconds ?? 1,
				functionResponseTypes: ["ReportBatchItemFailures"],
				scalingConfig: {
					maximumConcurrency: inputs.eventQueue.maxConcurrency ?? 10,
				},
			},
			{ ...options, dependsOn: rolePolicy ? [rolePolicy, url] : [url] },
		);
	}
	if (inputs.schedule) {
		const rule = new aws.cloudwatch.EventRule(
			`${scope.prefix}-${inputs.name}-schedule`,
			{ scheduleExpression: inputs.schedule.expression },
			options,
		);
		const permission = new aws.lambda.Permission(
			`${scope.prefix}-${inputs.name}-schedule-invoke`,
			{
				action: "lambda:InvokeFunction",
				function: fn.name,
				principal: "events.amazonaws.com",
				sourceArn: rule.arn,
			},
			{ ...options, dependsOn: [url] },
		);
		new aws.cloudwatch.EventTarget(
			`${scope.prefix}-${inputs.name}-schedule-target`,
			{
				rule: rule.name,
				arn: fn.arn,
				input: JSON.stringify({
					source: "telos.schedule",
					path: inputs.schedule.path,
					secret: inputs.schedule.secret,
				}),
			},
			{ ...options, dependsOn: [permission] },
		);
	}
	if (inputs.background) {
		const rule = new aws.cloudwatch.EventRule(
			`${scope.prefix}-${inputs.name}-jobs`,
			{ scheduleExpression: "rate(1 minute)" },
			options,
		);
		const permission = new aws.lambda.Permission(
			`${scope.prefix}-${inputs.name}-jobs-invoke`,
			{
				action: "lambda:InvokeFunction",
				function: fn.name,
				principal: "events.amazonaws.com",
				sourceArn: rule.arn,
			},
			{ ...options, dependsOn: [url] },
		);
		new aws.cloudwatch.EventTarget(
			`${scope.prefix}-${inputs.name}-jobs-target`,
			{
				rule: rule.name,
				arn: fn.arn,
				input: JSON.stringify({ source: "telos.jobs" }),
			},
			{ ...options, dependsOn: [permission] },
		);
	}
	return {
		url: url.functionUrl,
		functionName: fn.name,
		functionArn: fn.arn,
		...(eventInfra ? { details: eventInfra.details } : {}),
	};
}

/**
 * Durable SQS queue + DLQ, optional EventBridge Scheduler group/role for one-time
 * delayed events, and optional CodeBuild terminal EventBridge rules (default bus +
 * cross-account custom bus) feeding the queue.
 */
function realizeEventQueue(
	scope: AwsScope,
	runtimeName: string,
	config: AwsEventQueue,
	timeoutSeconds?: number,
) {
	const options = { provider: scope.provider };
	const base = `${scope.prefix}-${runtimeName}`;
	const dlq = new aws.sqs.Queue(
		`${base}-reconcile-dlq`,
		{ messageRetentionSeconds: 1_209_600 },
		options,
	);
	const queue = new aws.sqs.Queue(
		`${base}-reconcile`,
		{
			visibilityTimeoutSeconds: Math.max((timeoutSeconds ?? 30) * 2, 300),
			messageRetentionSeconds: 345_600,
			receiveWaitTimeSeconds: 20,
			redrivePolicy: dlq.arn.apply((arn) =>
				JSON.stringify({
					deadLetterTargetArn: arn,
					maxReceiveCount: config.maxReceiveCount ?? 5,
				}),
			),
		},
		options,
	);

	let scheduleGroup: aws.scheduler.ScheduleGroup | undefined;
	let schedulerRole: aws.iam.Role | undefined;
	if (config.scheduler) {
		scheduleGroup = new aws.scheduler.ScheduleGroup(
			`${base}-schedules`,
			{ name: `${base}-reconcile`.slice(0, 64) },
			options,
		);
		schedulerRole = new aws.iam.Role(
			`${base}-scheduler-role`,
			{
				assumeRolePolicy: JSON.stringify({
					Version: "2012-10-17",
					Statement: [
						{
							Effect: "Allow",
							Principal: { Service: "scheduler.amazonaws.com" },
							Action: "sts:AssumeRole",
						},
					],
				}),
			},
			options,
		);
		new aws.iam.RolePolicy(
			`${base}-scheduler-policy`,
			{
				role: schedulerRole.id,
				policy: queue.arn.apply((arn) =>
					JSON.stringify({
						Version: "2012-10-17",
						Statement: [
							{
								Sid: "SendScheduledEventsToQueue",
								Effect: "Allow",
								Action: ["sqs:SendMessage"],
								Resource: arn,
							},
						],
					}),
				),
			},
			options,
		);
	}

	let eventBus: aws.cloudwatch.EventBus | undefined;
	if (config.codebuildProjectPrefix) {
		const eventPattern = JSON.stringify({
			source: ["aws.codebuild"],
			"detail-type": ["CodeBuild Build State Change"],
			detail: {
				"build-status": [
					"SUCCEEDED",
					"FAILED",
					"FAULT",
					"STOPPED",
					"TIMED_OUT",
				],
				"project-name": [{ prefix: config.codebuildProjectPrefix }],
			},
		});
		const defaultRule = new aws.cloudwatch.EventRule(
			`${base}-codebuild`,
			{ eventPattern },
			options,
		);
		eventBus = new aws.cloudwatch.EventBus(
			`${base}-events`,
			{ name: `${base}-events`.slice(0, 64) },
			options,
		);
		const busRule = new aws.cloudwatch.EventRule(
			`${base}-codebuild-bus`,
			{ eventBusName: eventBus.name, eventPattern },
			options,
		);
		const queuePolicy = new aws.sqs.QueuePolicy(
			`${base}-reconcile-policy`,
			{
				queueUrl: queue.url,
				policy: pulumi
					.all([queue.arn, defaultRule.arn, busRule.arn])
					.apply(([queueArn, defaultRuleArn, busRuleArn]) =>
						JSON.stringify({
							Version: "2012-10-17",
							Statement: [
								{
									Sid: "AllowCodeBuildEventBridgeRules",
									Effect: "Allow",
									Principal: { Service: "events.amazonaws.com" },
									Action: "sqs:SendMessage",
									Resource: queueArn,
									Condition: {
										ArnEquals: {
											"aws:SourceArn": [defaultRuleArn, busRuleArn],
										},
									},
								},
							],
						}),
					),
			},
			options,
		);
		new aws.cloudwatch.EventTarget(
			`${base}-codebuild-target`,
			{ rule: defaultRule.name, arn: queue.arn },
			{ ...options, dependsOn: [queuePolicy] },
		);
		new aws.cloudwatch.EventTarget(
			`${base}-codebuild-bus-target`,
			{ eventBusName: eventBus.name, rule: busRule.name, arn: queue.arn },
			{ ...options, dependsOn: [queuePolicy] },
		);
	}

	const iamStatements = pulumi
		.all([
			queue.arn,
			scheduleGroup ? scheduleGroup.arn : pulumi.output(undefined),
			schedulerRole ? schedulerRole.arn : pulumi.output(undefined),
			eventBus ? eventBus.arn : pulumi.output(undefined),
		])
		.apply(([queueArn, groupArn, schedRoleArn, busArn]) => {
			const extra: object[] = [
				{
					Sid: "ReconcileQueueAccess",
					Effect: "Allow",
					Action: [
						"sqs:SendMessage",
						"sqs:ReceiveMessage",
						"sqs:DeleteMessage",
						"sqs:GetQueueAttributes",
						"sqs:ChangeMessageVisibility",
					],
					Resource: queueArn,
				},
			];
			if (groupArn && schedRoleArn) {
				const schedulesArn = `${groupArn.replace(":schedule-group/", ":schedule/")}/*`;
				extra.push(
					{
						Sid: "ReconcileOneTimeSchedules",
						Effect: "Allow",
						Action: [
							"scheduler:CreateSchedule",
							"scheduler:UpdateSchedule",
							"scheduler:DeleteSchedule",
							"scheduler:GetSchedule",
						],
						Resource: [groupArn, schedulesArn],
					},
					{
						Sid: "PassReconcileSchedulerRole",
						Effect: "Allow",
						Action: ["iam:PassRole"],
						Resource: schedRoleArn,
						Condition: {
							StringEquals: {
								"iam:PassedToService": "scheduler.amazonaws.com",
							},
						},
					},
				);
			}
			if (busArn) {
				extra.push({
					Sid: "ManageCodeBuildEventBusPermissions",
					Effect: "Allow",
					Action: [
						"events:PutPermission",
						"events:RemovePermission",
						"events:DescribeEventBus",
					],
					Resource: busArn,
				});
			}
			return extra;
		});

	const environment: Record<string, pulumi.Input<string>> = {
		TELOS_RECONCILE_QUEUE_URL: queue.url,
		TELOS_RECONCILE_QUEUE_ARN: queue.arn,
		...(scheduleGroup
			? { TELOS_RECONCILE_SCHEDULE_GROUP: scheduleGroup.name }
			: {}),
		...(schedulerRole
			? { TELOS_RECONCILE_SCHEDULER_ROLE_ARN: schedulerRole.arn }
			: {}),
		...(eventBus
			? {
					TELOS_CODEBUILD_EVENT_BUS_ARN: eventBus.arn,
					TELOS_CODEBUILD_EVENT_BUS_NAME: eventBus.name,
				}
			: {}),
	};

	const details: Record<string, pulumi.Input<string>> = {
		reconcileQueueUrl: queue.url,
		reconcileQueueArn: queue.arn,
		...(scheduleGroup ? { reconcileScheduleGroup: scheduleGroup.name } : {}),
		...(eventBus ? { codebuildEventBusArn: eventBus.arn } : {}),
	};

	return { queue, iamStatements, environment, details };
}

export type WebAppInputs = {
	readonly name: string;
	readonly assetsDirectory: string;
	readonly api: string;
	readonly spa: boolean;
	/** The URL of the runtime that serves this app's API, wherever it runs. */
	readonly apiUrl: pulumi.Output<string>;
};

/** A web app in S3 behind CloudFront, with the API prefix routed to its runtime and stripped on the way. */
export function realizeWebApp(
	scope: AwsScope,
	webApp: WebAppInputs,
): { readonly url: pulumi.Output<string> } {
	const options = { provider: scope.provider };
	const id = `${scope.prefix}-web`;
	const bucket = new aws.s3.Bucket(id, { forceDestroy: true }, options);
	const access = new aws.cloudfront.OriginAccessControl(
		`${id}-oac`,
		{
			originAccessControlOriginType: "s3",
			signingBehavior: "always",
			signingProtocol: "sigv4",
		},
		options,
	);
	for (const file of walk(webApp.assetsDirectory)) {
		const key = relative(webApp.assetsDirectory, file).split("\\").join("/");
		new aws.s3.BucketObject(
			`${id}-${key.replace(/[^A-Za-z0-9._-]/gu, "_")}`,
			{
				bucket: bucket.id,
				key,
				source: new pulumi.asset.FileAsset(file),
				contentType: CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
				cacheControl:
					key === "index.html"
						? "no-cache"
						: "public, max-age=31536000, immutable",
			},
			options,
		);
	}
	const stripPrefix = new aws.cloudfront.Function(
		`${scope.prefix}-strip-api`,
		{
			runtime: "cloudfront-js-2.0",
			code: `function handler(event) { var r = event.request; if (r.uri.indexOf(${JSON.stringify(webApp.api)}) === 0) { r.uri = r.uri.slice(${webApp.api.length}) || "/"; } return r; }`,
		},
		options,
	);
	// Rewrite extensionless web paths to /index.html on the web behavior only.
	// Using distribution-level customErrorResponses for 403/404 would swallow
	// 403/404 JSON responses from the /api/* origin and turn them into 200 HTML.
	const spaFallback = webApp.spa
		? new aws.cloudfront.Function(
				`${scope.prefix}-spa-fallback`,
				{
					runtime: "cloudfront-js-2.0",
					code: 'function handler(event) { var r = event.request; var last = r.uri.slice(r.uri.lastIndexOf("/") + 1); if (last.indexOf(".") === -1) { r.uri = "/index.html"; } return r; }',
				},
				options,
			)
		: undefined;
	const apiHost = webApp.apiUrl.apply((value) => new URL(value).hostname);
	const distribution = new aws.cloudfront.Distribution(
		`${scope.prefix}-cdn`,
		{
			enabled: true,
			// Do not block the deploy on edge propagation (minutes). The URL starts
			// serving on its own once CloudFront finishes; nothing later depends on it.
			waitForDeployment: false,
			defaultRootObject: "index.html",
			origins: [
				{
					originId: "web",
					domainName: bucket.bucketRegionalDomainName,
					originAccessControlId: access.id,
				},
				{
					originId: "api",
					domainName: apiHost,
					customOriginConfig: {
						httpPort: 80,
						httpsPort: 443,
						originProtocolPolicy: "https-only",
						originSslProtocols: ["TLSv1.2"],
					},
				},
			],
			defaultCacheBehavior: {
				targetOriginId: "web",
				viewerProtocolPolicy: "redirect-to-https",
				allowedMethods: ["GET", "HEAD", "OPTIONS"],
				cachedMethods: ["GET", "HEAD"],
				cachePolicyId: CACHING_OPTIMIZED,
				compress: true,
				...(spaFallback
					? {
							functionAssociations: [
								{
									eventType: "viewer-request",
									functionArn: spaFallback.arn,
								},
							],
						}
					: {}),
			},
			orderedCacheBehaviors: [
				{
					pathPattern: `${webApp.api}/*`,
					targetOriginId: "api",
					viewerProtocolPolicy: "https-only",
					allowedMethods: [
						"GET",
						"HEAD",
						"OPTIONS",
						"PUT",
						"POST",
						"PATCH",
						"DELETE",
					],
					cachedMethods: ["GET", "HEAD"],
					cachePolicyId: CACHING_DISABLED,
					originRequestPolicyId: ALL_VIEWER_EXCEPT_HOST,
					functionAssociations: [
						{ eventType: "viewer-request", functionArn: stripPrefix.arn },
					],
				},
			],
			customErrorResponses: [],
			restrictions: { geoRestriction: { restrictionType: "none" } },
			viewerCertificate: { cloudfrontDefaultCertificate: true },
		},
		options,
	);
	new aws.s3.BucketPolicy(
		`${id}-policy`,
		{
			bucket: bucket.id,
			policy: pulumi
				.all([bucket.arn, distribution.arn])
				.apply(([bucketArn, distributionArn]) =>
					JSON.stringify({
						Version: "2012-10-17",
						Statement: [
							{
								Effect: "Allow",
								Principal: { Service: "cloudfront.amazonaws.com" },
								Action: "s3:GetObject",
								Resource: `${bucketArn}/*`,
								Condition: {
									StringEquals: { "AWS:SourceArn": distributionArn },
								},
							},
						],
					}),
				),
		},
		options,
	);
	return {
		url: distribution.domainName.apply((domain) => `https://${domain}`),
	};
}
