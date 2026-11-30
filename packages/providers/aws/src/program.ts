import { readdirSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import type { DatabaseOutputs, RealizedOutputs } from "telos/platform";
import type { AwsSchedule } from "./index.ts";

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

export type RuntimeInputs = {
	readonly schedule?: AwsSchedule;
	readonly background?: boolean;
	readonly timeoutSeconds?: number;
	readonly name: string;
	/** Directory holding index.mjs with the Lambda handler. */
	readonly lambdaDirectory: string;
	/** Secret values by name for the runtime's bindings. */
	readonly secrets: Readonly<Record<string, string>>;
	/** Every database the app declares, wherever it was realized. */
	readonly databases: RealizedOutputs["databases"];
	readonly memoryMb: number;
	readonly dependsOn: readonly pulumi.Resource[];
	readonly environment?: Readonly<Record<string, string>>;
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
} {
	const options = { provider: scope.provider };
	const others = (inputs.peers ?? []).filter((peer) => peer !== inputs.name);
	// A single runtime keeps the resource names it always had.
	const part = others.length > 0 ? `-${inputs.name}` : "";
	const statements = [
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
	if (statements.length > 0) {
		new aws.iam.RolePolicy(
			`${scope.prefix}-lambda-policy${part}`,
			{
				role: role.id,
				policy: JSON.stringify({
					Version: "2012-10-17",
					Statement: statements,
				}),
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
		pulumi.all(urls).apply((resolved) =>
			JSON.stringify({
				databases: Object.fromEntries(
					Object.entries(resolved).map(([name, url]) => [name, { url }]),
				),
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
					TELOS_BINDINGS: bindings,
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
	return { url: url.functionUrl, functionName: fn.name };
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
			customErrorResponses: webApp.spa
				? [403, 404].map((errorCode) => ({
						errorCode,
						responseCode: 200,
						responsePagePath: "/index.html",
					}))
				: [],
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
