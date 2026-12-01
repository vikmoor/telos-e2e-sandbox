import { createHash } from "node:crypto";
import {
	cpSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, relative, resolve } from "node:path";
import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import type {
	DeploymentPlan,
	RealizeContext,
	RealizedOutputs,
} from "telos/platform";
import type { WebDelivery } from "telos/web";
import {
	ALL_VIEWER_EXCEPT_HOST,
	type AwsScope,
	CACHING_DISABLED,
	CONTENT_TYPES,
	walk,
} from "./program.ts";

export async function packageWebServer(
	context: Pick<RealizeContext, "stageDirectory" | "buildDirectory">,
	app: DeploymentPlan["webApps"][number],
) {
	if (!app.server) throw new Error("Missing packaged web server.");
	const directory = join(context.stageDirectory, "lambda-web", app.name);
	mkdirSync(directory, { recursive: true });
	const source = join(directory, "entry.ts");
	writeFileSync(
		source,
		[
			`import { fetch } from ${JSON.stringify(resolve(context.buildDirectory, app.server.entry))};`,
			`import { webHandler } from ${JSON.stringify(join(import.meta.dirname, "web-handler.ts"))};`,
			"export const handler = webHandler(fetch);",
		].join("\n"),
	);
	const result = await Bun.build({
		entrypoints: [source],
		target: "node",
		format: "esm",
		// The Lambda Node runtime ships the AWS SDK.
		external: [
			"@aws-sdk/client-dynamodb",
			"sharp",
			"@napi-rs/canvas",
			"unpdf",
			"bun:sqlite",
		],
		throw: false,
	});
	const artifact = result.outputs[0];
	if (!result.success || !artifact || result.outputs.length !== 1)
		throw new Error(
			`Packaging web server ${app.name} failed:\n${result.logs.join("\n")}`,
		);
	const path = join(directory, "index.mjs");
	await Bun.write(path, artifact);
	await packageRenderers(
		join(directory, "renderers"),
		rendererPackages(app.server.delivery),
	);
	return path;
}

export function realizeServerWeb(
	scope: AwsScope,
	inputs: {
		name: string;
		region: string;
		assets: string;
		artifact: string;
		delivery: WebDelivery;
		api: string;
		apiUrl: pulumi.Output<string>;
		files?: RealizedOutputs["runtimes"][string]["files"];
		providerArgs?: aws.ProviderArgs;
	},
) {
	const { delivery } = inputs;
	const fileRoutes = delivery.routes.some((route) => route.origin === "files");
	if (fileRoutes && !inputs.files)
		throw new Error(
			"File delivery requires an AWS runtime with managed file storage.",
		);
	const managed = delivery.routes.some(
		(route) =>
			(route.origin === "media" && route.renditions) ||
			route.origin === "files",
	);
	const legacyFallback = delivery.routes.some(
		(route) => route.origin === "media" && !route.renditions && route.fallback,
	);
	const hasBytes = delivery.routes.some(
		(route) =>
			route.origin === "assets" ||
			route.origin === "media" ||
			route.origin === "files",
	);

	const id = `${scope.prefix}-web-${inputs.name.toLowerCase()}`;
	const options = { provider: scope.provider };
	const tenant = delivery.tenant;
	if (
		tenant &&
		!/^arn:[^:]+:acm:us-east-1:[0-9]{12}:certificate\/.+$/u.test(
			tenant.certificateArn ?? "",
		)
	)
		throw new Error(
			`Web app "${inputs.name}" requires an issued us-east-1 ACM certificate for its tenant aliases.`,
		);
	const byteDelivery = hasBytes
		? realizeByteDelivery(
				id,
				delivery,
				inputs.region === "us-east-1"
					? scope.provider
					: new aws.Provider(`${id}-edge-region`, {
							...inputs.providerArgs,
							region: "us-east-1",
						}),
			)
		: undefined;
	const bucket = new aws.s3.Bucket(
		`${id}-assets`,
		{ forceDestroy: true },
		options,
	);
	new aws.s3.BucketPublicAccessBlock(
		`${id}-assets-privacy`,
		{
			bucket: bucket.id,
			blockPublicAcls: true,
			ignorePublicAcls: true,
			blockPublicPolicy: true,
			restrictPublicBuckets: true,
		},
		options,
	);
	for (const file of walk(inputs.assets)) {
		const key = relative(inputs.assets, file).split("\\").join("/");
		const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
		new aws.s3.BucketObject(
			`${id}-asset-${hash}`,
			{
				bucket: bucket.id,
				key,
				source: new pulumi.asset.FileAsset(file),
				contentType: CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
			},
			options,
		);
	}
	const table = tenant
		? new aws.dynamodb.Table(
				`${id}-tenants`,
				{
					billingMode: "PAY_PER_REQUEST",
					hashKey: "host",
					attributes: [{ name: "host", type: "S" }],
				},
				options,
			)
		: undefined;
	const role = new aws.iam.Role(
		`${scope.prefix}-lambda-role-web-${inputs.name.toLowerCase()}`,
		{
			assumeRolePolicy: JSON.stringify({
				Version: "2012-10-17",
				Statement: [
					{
						Effect: "Allow",
						Action: "sts:AssumeRole",
						Principal: { Service: "lambda.amazonaws.com" },
					},
				],
			}),
		},
		options,
	);
	const policy = new aws.iam.RolePolicy(
		`${id}-read`,
		{
			role: role.id,
			policy: pulumi
				.all([bucket.arn, table?.arn ?? "", inputs.files?.arn ?? ""])
				.apply(([assetsArn, tableArn, filesArn]) => {
					const statements: {
						Effect: string;
						Action: string | string[];
						Resource: string | string[];
					}[] = [
						{
							Effect: "Allow",
							Action: [
								"logs:CreateLogGroup",
								"logs:CreateLogStream",
								"logs:PutLogEvents",
							],
							Resource: "*",
						},
						{
							Effect: "Allow",
							Action: "s3:GetObject",
							Resource: `${assetsArn}/*`,
						},
						{ Effect: "Allow", Action: "s3:ListBucket", Resource: assetsArn },
					];
					if (tableArn)
						statements.push({
							Effect: "Allow",
							Action: "dynamodb:GetItem",
							Resource: tableArn,
						});
					if (filesArn && fileRoutes) {
						statements.push(
							{ Effect: "Allow", Action: "s3:ListBucket", Resource: filesArn },
							{
								Effect: "Allow",
								Action: "s3:GetObject",
								Resource: [`${filesArn}/records/*`, `${filesArn}/files/*`],
							},
							{
								Effect: "Allow",
								Action: ["s3:PutObject", "s3:DeleteObject"],
								Resource: `${filesArn}/files/*/original/_telos/*`,
							},
						);
					}
					const visibility = { "s3:ExistingObjectTag/visibility": "public" };
					const media = delivery.media;
					const resource =
						media &&
						`${assetsArn.slice(0, assetsArn.lastIndexOf(":") + 1)}${media.bucket}/media/*`;
					return JSON.stringify({
						Version: "2012-10-17",
						Statement: resource
							? [
									...statements,
									...(legacyFallback
										? [
												{
													Effect: "Allow",
													Action: "s3:ListBucket",
													Resource: resource.slice(0, -"/media/*".length),
													Condition: {
														StringLike: { "s3:prefix": "media/*/*/*.*" },
													},
												},
											]
										: []),
									...(managed
										? [
												{
													Effect: "Allow",
													Action: ["s3:PutObject", "s3:PutObjectTagging"],
													Resource: `${resource}/_telos/*`,
													Condition: {
														StringEquals: {
															"s3:RequestObjectTag/visibility": "public",
														},
													},
												},
											]
										: []),
									{
										Effect: "Allow",
										Action: "s3:GetObject",
										Resource: resource,
										Condition: { StringEquals: visibility },
									},
									{
										Effect: "Deny",
										Action: "s3:GetObject*",
										Resource: resource,
										Condition: { StringNotEquals: visibility },
									},
								]
							: statements,
					});
				}),
		},
		options,
	);
	const secret = new random.RandomPassword(`${id}-origin-secret`, {
		length: 48,
		special: false,
	});
	const fn = new aws.lambda.Function(
		`${id}-dispatcher`,
		{
			runtime: "nodejs22.x",
			handler: "index.handler",
			role: role.arn,
			code: new pulumi.asset.AssetArchive({
				"index.mjs": new pulumi.asset.FileAsset(inputs.artifact),
				...(rendererPackages(delivery).length
					? {
							node_modules: new pulumi.asset.FileArchive(
								join(dirname(inputs.artifact), "renderers", "node_modules"),
							),
						}
					: {}),
			}),
			memorySize: managed ? 1536 : 512,
			timeout: 30,
			environment: {
				variables: {
					TELOS_WEB_DELIVERY: JSON.stringify({ delivery, api: inputs.api }),
					TELOS_WEB_ASSETS: bucket.id,
					TELOS_WEB_ORIGIN_SECRET: secret.result,
					TELOS_WEB_API: inputs.apiUrl,
					...(fileRoutes && inputs.files
						? {
								TELOS_FILE_BUCKET: inputs.files.bucket,
								TELOS_FILE_REGION: inputs.files.region,
							}
						: {}),
					...(table ? { TELOS_WEB_TENANTS: table.name } : {}),
				},
			},
		},
		{ ...options, dependsOn: [policy] },
	);
	const url = new aws.lambda.FunctionUrl(
		`${id}-url`,
		{
			functionName: fn.name,
			authorizationType: "NONE",
		},
		options,
	);
	const invokeUrl = new aws.lambda.Permission(
		`${id}-invoke-url`,
		{
			action: "lambda:InvokeFunctionUrl",
			function: fn.name,
			principal: "*",
			functionUrlAuthType: "NONE",
		},
		{ ...options, dependsOn: [url] },
	);
	new aws.lambda.Permission(
		`${id}-invoke-via-url`,
		{
			action: "lambda:InvokeFunction",
			function: fn.name,
			principal: "*",
			invokedViaFunctionUrl: true,
		},
		{ ...options, dependsOn: [invokeUrl] },
	);
	const edge = new aws.cloudfront.Function(
		`${id}-host`,
		{
			runtime: "cloudfront-js-2.0",
			code: `function handler(event) {
			var r = event.request;
			delete r.headers["x-telos-origin"];
			delete r.headers["x-telos-object-probe"];
			delete r.headers["x-telos-legacy-transform"];
			r.headers["x-telos-host"] = { value: r.headers.host.value };
			return r;
		}`,
		},
		options,
	);
	const cdn = new aws.cloudfront.Distribution(
		`${id}-cdn`,
		{
			enabled: true,
			waitForDeployment: false,
			...(tenant ? { aliases: [...tenant.hosts] } : {}),
			origins: [
				{
					originId: "dispatcher",
					domainName: url.functionUrl.apply((value) => new URL(value).hostname),
					customHeaders: [{ name: "x-telos-origin", value: secret.result }],
					customOriginConfig: {
						httpPort: 80,
						httpsPort: 443,
						originProtocolPolicy: "https-only",
						originSslProtocols: ["TLSv1.2"],
					},
				},
			],
			defaultCacheBehavior: {
				targetOriginId: "dispatcher",
				viewerProtocolPolicy: "redirect-to-https",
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
					{ eventType: "viewer-request", functionArn: edge.arn },
				],
				...(byteDelivery
					? {
							lambdaFunctionAssociations: [
								{
									eventType: "origin-request",
									lambdaArn: byteDelivery.qualifiedArn,
								},
							],
						}
					: {}),
				compress: !byteDelivery,
			},
			customErrorResponses: [
				400, 403, 404, 405, 414, 416, 500, 501, 502, 503, 504,
			].map((errorCode) => ({ errorCode, errorCachingMinTtl: 0 })),
			restrictions: { geoRestriction: { restrictionType: "none" } },
			viewerCertificate: tenant
				? {
						acmCertificateArn: tenant.certificateArn,
						sslSupportMethod: "sni-only",
						minimumProtocolVersion: "TLSv1.2_2021",
					}
				: { cloudfrontDefaultCertificate: true },
		},
		options,
	);
	return {
		url: cdn.domainName.apply((domain) => `https://${domain}`),
		...(table && tenant
			? {
					tenantHandle: table.name.apply((name) =>
						JSON.stringify({
							table: name,
							region: inputs.region,
							hosts: tenant.hosts,
						}),
					),
				}
			: {}),
	};
}

function realizeByteDelivery(
	id: string,
	delivery: WebDelivery,
	provider: aws.Provider,
) {
	const options = { provider };
	const role = new aws.iam.Role(
		`${id}-edge-role`,
		{
			assumeRolePolicy: JSON.stringify({
				Version: "2012-10-17",
				Statement: [
					{
						Effect: "Allow",
						Action: "sts:AssumeRole",
						Principal: {
							Service: ["lambda.amazonaws.com", "edgelambda.amazonaws.com"],
						},
					},
				],
			}),
		},
		options,
	);
	const logs = new aws.iam.RolePolicyAttachment(
		`${id}-edge-logs`,
		{
			role: role.name,
			policyArn:
				"arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
		},
		options,
	);
	const routes = delivery.routes.map(({ pattern, origin }) => ({
		pattern,
		origin,
	}));
	const source = readFileSync(
		join(import.meta.dirname, "web-edge.cjs"),
		"utf8",
	);
	return new aws.lambda.Function(
		`${id}-edge-bytes`,
		{
			runtime: "nodejs22.x",
			handler: "index.handler",
			role: role.arn,
			publish: true,
			timeout: 30,
			code: new pulumi.asset.AssetArchive({
				"index.js": new pulumi.asset.StringAsset(`${source}
exports.handler = exports.byteDelivery(${JSON.stringify(routes)});`),
			}),
		},
		{ ...options, dependsOn: [logs] },
	);
}

function rendererPackages(delivery: WebDelivery) {
	const kinds = new Set(
		delivery.routes.flatMap((route) =>
			route.origin === "files"
				? Object.values(route.renditions).map((definition) => definition.kind)
				: route.origin === "media" && route.renditions && !route.fallback
					? [route.renditions.kind]
					: [],
		),
	);
	return [
		...(kinds.has("image") ? ["sharp"] : []),
		...(kinds.has("pdf") ? ["unpdf", "@napi-rs/canvas"] : []),
	];
}

export async function packageRenderers(
	staging: string,
	packages: readonly string[],
) {
	if (!packages.length) return;
	const require = createRequire(
		import.meta.resolve("telos/internal/renditions"),
	);
	mkdirSync(staging, { recursive: true });
	const modules = join(staging, "node_modules");
	rmSync(modules, { recursive: true, force: true });
	const copied = new Set<string>();
	function copyPackage(name: string, from: NodeJS.Require) {
		if (copied.has(name)) return;
		const manifestPath = packageManifest(name, from);
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		const loader = createRequire(manifestPath);
		cpSync(dirname(manifestPath), join(modules, name), { recursive: true });
		copied.add(name);
		for (const dependency of Object.keys(manifest.dependencies ?? {}))
			copyPackage(dependency, loader);
		for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) {
			if (/linux-x64(?:-gnu)?$/u.test(dependency))
				copyPackage(dependency, loader);
		}
	}
	try {
		for (const name of packages) copyPackage(name, require);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND")
			throw error;
		// Cross-platform developers may only have their host's native binaries installed.
		rmSync(modules, { recursive: true, force: true });
		const dependencies = Object.fromEntries(
			packages.map((name) => {
				const manifest = JSON.parse(
					readFileSync(packageManifest(name, require), "utf8"),
				);
				return [name, manifest.version];
			}),
		);
		writeFileSync(
			join(staging, "package.json"),
			JSON.stringify({ private: true, dependencies }),
		);
		const install = Bun.spawn(
			[
				"bun",
				"install",
				"--os",
				"linux",
				"--cpu",
				"x64",
				"--ignore-scripts",
				"--linker",
				"hoisted",
			],
			{
				cwd: staging,
				stdout: "inherit",
				stderr: "inherit",
			},
		);
		if ((await install.exited) !== 0)
			throw new Error("Could not install Linux x64 rendition workers.");
	}
}

function packageManifest(name: string, require: NodeJS.Require): string {
	try {
		return require.resolve(`${name}/package.json`);
	} catch (error) {
		if (
			(error as NodeJS.ErrnoException).code !== "ERR_PACKAGE_PATH_NOT_EXPORTED"
		)
			throw error;
	}
	let directory = dirname(require.resolve(name));
	while (directory !== dirname(directory)) {
		const path = join(directory, "package.json");
		try {
			if (JSON.parse(readFileSync(path, "utf8")).name === name) return path;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		directory = dirname(directory);
	}
	throw new Error(`Missing manifest for ${name}.`);
}
