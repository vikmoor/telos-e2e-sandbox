import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type * as pulumi from "@pulumi/pulumi";
import { JOBS_DATABASE } from "telos/internal/jobs-schema";
import {
	type Provider,
	previewDomain,
	type RealizeContext,
	type Realized,
} from "telos/platform";
import { effectiveProfile } from "./clients.ts";

export { effectiveProfile } from "./clients.ts";

import { route53 } from "./dns.ts";

export {
	type AwsProfile,
	configureKeys,
	configureSso,
	hasAwsCli,
	type Identity,
	type IdentityResult,
	listProfiles,
	resolveIdentity,
	ssoLogin,
	writeKeyProfile,
} from "./credentials.ts";
export { type Route53Options, route53 } from "./dns.ts";
export {
	connectGithubOidc,
	type DeployPolicyInputs,
	deployRolePolicy,
	type GithubOidcOptions,
	type GithubOidcResult,
	githubTrustPolicy,
	linkCleanupPolicy,
	linkRolePolicy,
	type PreviewPolicyInputs,
	previewRolePolicy,
	stageRolePatterns,
} from "./github.ts";
export type { AwsHost, AwsHostOptions, ConnectResult } from "./host.ts";
export {
	awsHost,
	connectAwsHost,
	defaultBucketName,
} from "./host.ts";

export type AwsSchedule = {
	readonly expression: string;
	readonly path: string;
	readonly secret: string;
};

export type AwsEventQueue = {
	/** Internal POST endpoint invoked by SQS Event Source Mapping with `{ records }`. */
	readonly path: string;
	/** Declared secret name presented in `x-telos-schedule-key` when invoking `path`. */
	readonly secret: string;
	/** Provision an EventBridge Scheduler group and target IAM role for one-time delayed events. */
	readonly scheduler?: boolean;
	/**
	 * Provision EventBridge rules (default bus + cross-account custom bus) matching CodeBuild
	 * terminal state changes for projects starting with this prefix (e.g. `"telos-executor-"`).
	 */
	readonly codebuildProjectPrefix?: string;
	/** SQS batch size (default 10). */
	readonly batchSize?: number;
	/** SQS batching window in seconds (default 1). */
	readonly batchingWindowSeconds?: number;
	/** Maximum concurrent Lambda invocations from this SQS source (default 10). */
	readonly maxConcurrency?: number;
	/** Maximum receives before moving a message to the dead-letter queue (default 5). */
	readonly maxReceiveCount?: number;
};

export type AwsProviderOptions = {
	/** Invoke an internal POST endpoint periodically, authenticated using a declared secret. */
	readonly schedule?: AwsSchedule;
	/** Provision a durable SQS event queue (plus optional EventBridge Scheduler & CodeBuild rules) wired to the runtime Lambda. */
	readonly eventQueue?: AwsEventQueue;
	readonly timeoutSeconds?: number;
	readonly region: string;
	/** AWS_PROFILE for credentials. Omit to use the ambient credential chain. */
	readonly profile?: string;
	/** Lambda memory in MB. Default 512. */
	readonly memoryMb?: number;
	/**
	 * Deploy into another account by assuming a role there, such as one the
	 * console linked (`arn:aws:iam::<account>:role/telos-link-<name>`). The
	 * host stays where it is; only this stage's resources move.
	 */
	readonly assumeRole?: {
		readonly roleArn: string;
		readonly externalId?: string;
	};
	/** Extra environment for every runtime, beyond TELOS_BINDINGS. Not for secrets. */
	readonly environment?: Readonly<Record<string, string>>;
	/** IAM statements attached to every runtime's role, for apps that call AWS themselves. */
	readonly iamStatements?: readonly object[];
};

/** Bundle the runtime behind Hono's Lambda adapter into `<stage>/lambda/index.mjs`. */
async function bundleLambda(
	context: Pick<RealizeContext, "stageDirectory" | "buildDirectory">,
	entry: string,
	/** The runtime's name when the application has several: each gets its own directory. */
	runtime?: string,
	eventQueue?: Pick<AwsEventQueue, "path" | "secret">,
	files = false,
): Promise<string> {
	const part = runtime ? `-${runtime}` : "";
	const directory = join(context.stageDirectory, `lambda${part}`);
	rmSync(directory, { recursive: true, force: true });
	mkdirSync(directory, { recursive: true });
	const source = join(context.stageDirectory, `lambda-entry${part}.ts`);
	const sqsLines = eventQueue
		? [
				" if (!event.requestContext && Array.isArray(event.Records) && event.Records[0]?.eventSource === 'aws:sqs') {",
				`  const key = JSON.parse(process.env.TELOS_BINDINGS ?? '{}').secrets?.[${JSON.stringify(eventQueue.secret)}];`,
				`  if (!key) throw new Error('Invalid event queue secret');`,
				`  const response = await fetch(new Request('http://internal' + ${JSON.stringify(eventQueue.path)}, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telos-schedule-key': key }, body: JSON.stringify({ records: event.Records }) }));`,
				"  if (!response.ok) throw new Error('Event queue invocation failed: ' + response.status);",
				"  return await response.json();",
				" }",
			]
		: [];
	writeFileSync(
		source,
		[
			`import { handle } from ${JSON.stringify(import.meta.resolve("hono/aws-lambda").replace("file://", ""))};`,
			`import { fetch, app } from ${JSON.stringify(resolve(context.buildDirectory, entry))};`,
			"const http = handle({ fetch } as never);",
			// A split application's runtimes call each other by invoking the other's function on its control path.
			"const remotes: Record<string, string> = JSON.parse(process.env.TELOS_REMOTES ?? '{}');",
			"if (Object.keys(remotes).length > 0) {",
			" let client: any;",
			" app.connect(async (runtime: string, request: unknown) => {",
			"  const name = remotes[runtime];",
			"  if (!name) throw new Error('There is no runtime ' + runtime + '.');",
			"  const { LambdaClient, InvokeCommand } = await import('@aws-sdk/client-lambda');",
			"  client ??= new LambdaClient({});",
			"  const result = await client.send(new InvokeCommand({ FunctionName: name, Payload: Buffer.from(JSON.stringify({ source: 'telos.control', request })) }));",
			"  if (result.FunctionError || !result.Payload) throw new Error('Runtime ' + runtime + ' failed' + (result.FunctionError ? ' (' + result.FunctionError + ')' : '') + '; inspect its logs.');",
			"  return JSON.parse(new TextDecoder().decode(result.Payload));",
			" });",
			"}",
			"export const handler = async (event: any, context: any) => {",
			" if (!event.requestContext && event.source === 'telos.control') return app.control(event.request);",
			" if (!event.requestContext && event.source === 'telos.jobs') {",
			"  const budgetMs = () => Math.max(1, context.getRemainingTimeInMillis() - 5000);",
			"  const [events, jobs] = await Promise.allSettled([",
			"   app.events?.drain({ budgetMs: budgetMs() }).then(() => app.events?.prune()),",
			"   app.jobs?.drain({ maxJobs: 100, budgetMs: budgetMs() }),",
			"  ]);",
			"  if (events.status === 'rejected') throw events.reason;",
			"  if (jobs.status === 'rejected') throw jobs.reason;",
			"  return jobs.value;",
			" }",
			" if (!event.requestContext && event.source === 'telos.schedule') {",
			"  const key = JSON.parse(process.env.TELOS_BINDINGS ?? '{}').secrets?.[event.secret];",
			"  if (!key || typeof event.path !== 'string' || !event.path.startsWith('/')) throw new Error('Invalid schedule');",
			"  const response = await fetch(new Request('http://internal' + event.path, { method: 'POST', headers: { 'x-telos-schedule-key': key } }));",
			"  if (!response.ok) throw new Error('Scheduled invocation failed: ' + response.status);",
			"  return await response.text();",
			" }",
			...sqsLines,
			" return http(event, context);",
			"};",
			"",
		].join("\n"),
	);
	const result = await Bun.build({
		entrypoints: [source],
		outdir: directory,
		target: "node",
		format: "esm",
		naming: "index.mjs",
		throw: false,
		// The Lambda runtime ships the AWS SDK; a split application's runtimes use it to invoke each other.
		external: [
			"@aws-sdk/client-lambda",
			"bun:sqlite",
			...(files ? ["sharp", "unpdf", "@napi-rs/canvas"] : []),
		],
		plugins: [
			{
				// Lambda only ever opens postgres:// URLs. Replace the embedded-PGlite modules with a
				// stub so nothing in the bundle references a package that is not shipped.
				name: "telos-no-pglite",
				setup(build) {
					build.onResolve(
						{ filter: /^(@electric-sql\/pglite|drizzle-orm\/pglite)$/u },
						(args) => ({
							path: args.path,
							namespace: "telos-stub",
						}),
					);
					build.onLoad({ filter: /.*/u, namespace: "telos-stub" }, () => ({
						contents:
							'const unavailable = () => { throw new Error("PGlite is not available in a deployed runtime; use a postgres:// URL."); };\nexport const PGlite = unavailable;\nexport const drizzle = unavailable;\nexport const types = {};\nexport default unavailable;\n',
						loader: "js",
					}));
				},
			},
		],
	});
	if (!result.success) {
		throw new Error(
			`Lambda bundling failed:\n${result.logs.map((log) => `  ${log.message}`).join("\n")}`,
		);
	}
	if (files) {
		const { packageRenderers } = await import("./server-web.ts");
		await packageRenderers(directory, ["sharp", "unpdf", "@napi-rs/canvas"]);
	}
	return directory;
}

/**
 * AWS as a provider: databases as RDS Postgres, runtimes as Lambdas behind
 * function URLs, web apps in S3 behind CloudFront with the API prefix routed
 * to the runtime. Each kind is realized on its own, so any of them can be
 * handed to another provider.
 */
export function aws(options: AwsProviderOptions): Provider {
	return {
		name: "aws",
		supports: ["database", "bucket", "runtime", "webApp"],
		runtimeResources: ["bucket", "cache"],
		preflight: async (context) =>
			context.shape.databases.map((database) => ({
				name: `database ${database.name}`,
				ok: true,
				detail: "provisioned by telos (RDS Postgres) on deploy",
			})),
		async control(context, request) {
			const [
				{ LambdaClient, InvokeCommand },
				{ fromIni, fromTemporaryCredentials },
			] = await Promise.all([
				import("@aws-sdk/client-lambda"),
				import("@aws-sdk/credential-providers"),
			]);
			const runtime = context.plan.runtimes[0];
			const details = context.receipt.details;
			const functionName =
				details?.[`function.${runtime?.name}`] ??
				details?.[`aws.function.${runtime?.name}`];
			if (!functionName)
				throw new Error(
					"Deployment has no invocation binding. Redeploy with the current Telos version.",
				);
			const profile = effectiveProfile(options.profile);
			const masterCredentials = profile ? fromIni({ profile }) : undefined;
			const credentials = options.assumeRole
				? fromTemporaryCredentials({
						...(masterCredentials ? { masterCredentials } : {}),
						clientConfig: { region: options.region },
						params: {
							RoleArn: options.assumeRole.roleArn,
							...(options.assumeRole.externalId
								? { ExternalId: options.assumeRole.externalId }
								: {}),
						},
					})
				: masterCredentials;
			const client = new LambdaClient({
				// Do not replay an operator command automatically after an ambiguous network failure.
				maxAttempts: 1,
				region: options.region,
				...(credentials ? { credentials } : {}),
			});
			try {
				const result = await client.send(
					new InvokeCommand({
						FunctionName: functionName,
						Payload: Buffer.from(
							JSON.stringify({ source: "telos.control", request }),
						),
					}),
				);
				if (result.FunctionError)
					throw new Error(
						`Runtime invocation failed (${result.FunctionError}); inspect its logs.`,
					);
				if (!result.Payload)
					throw new Error("Runtime returned no invocation result.");
				return JSON.parse(new TextDecoder().decode(result.Payload));
			} finally {
				client.destroy();
			}
		},
		async realize(context): Promise<Realized> {
			const [awsSdk, program] = await Promise.all([
				import("@pulumi/aws"),
				import("./program.ts"),
			]);
			const prefix = `${context.plan.application}-${context.stage}`;
			const profile = effectiveProfile(options.profile);
			const providerArgs = {
				region: options.region,
				...(profile ? { profile } : {}),
				...(options.assumeRole
					? {
							assumeRoles: [
								{
									roleArn: options.assumeRole.roleArn,
									sessionName: `telos-${prefix}`,
									...(options.assumeRole.externalId
										? { externalId: options.assumeRole.externalId }
										: {}),
								},
							],
						}
					: {}),
			};
			const scope = {
				prefix,
				provider: new awsSdk.Provider(
					`${prefix}-aws-${context.kind}${context.group ? `-${context.group}` : ""}`,
					providerArgs,
				),
			};
			const details: Record<string, pulumi.Input<string>> = {
				region: options.region,
			};
			switch (context.kind) {
				case "database":
					// RDS cannot branch an instance: a fork (`context.fork`) starts empty, as it always has.
					return {
						databases: program.realizeDatabases(
							scope,
							{ application: context.plan.application, stage: context.stage },
							context.plan.databases,
						),
						details,
					};
				case "bucket":
					return {
						buckets: program.realizeBuckets(
							scope,
							options.region,
							context.plan.buckets ?? [],
							context.resourceOwnerKind === "preview",
						),
						details,
					};
				case "cache":
					throw new Error(
						"AWS does not provision caches. Create the cache on Upstash.",
					);
				case "runtime": {
					const runtimes: Record<
						string,
						NonNullable<Realized["runtimes"]>[string]
					> = {};
					const filePlan = context.plan.files;
					const files = filePlan
						? (await import("./files.ts")).realizeFileStorage(
								scope,
								filePlan.legacyBuckets,
							)
						: undefined;
					for (const runtime of context.plan.runtimes) {
						const split = context.plan.runtimes.length > 1;
						const lambdaDirectory = await bundleLambda(
							context,
							runtime.entry,
							split ? runtime.name : undefined,
							options.eventQueue,
							Boolean(files),
						);
						const environment = { ...options.environment };
						if (context.tracing !== undefined)
							environment.TELOS_TRACE_LOG = context.tracing ? "1" : "0";
						const bundle = readFileSync(
							join(lambdaDirectory, "index.mjs"),
							"utf8",
						);
						const supportsTracing =
							bundle.includes("TELOS_TRACE_LOG") &&
							bundle.includes("telos.span");
						const realized = program.realizeRuntime(scope, {
							...(split
								? { peers: context.plan.runtimes.map((each) => each.name) }
								: {}),
							scheduleEnvironment: context.stage,
							background:
								runtime.eventWorker ||
								context.plan.databases.some((db) => db.name === JOBS_DATABASE),
							name: runtime.name,
							lambdaDirectory,
							secrets: context.secrets,
							databases: context.realized.databases,
							...(context.realized.buckets
								? { buckets: context.realized.buckets }
								: {}),
							...(context.realized.caches
								? { caches: context.realized.caches }
								: {}),
							memoryMb: options.memoryMb ?? (files ? 1536 : 512),
							...(files
								? { fileBucket: files.bucket, fileIam: files.iam }
								: {}),
							...(options.schedule ? { schedule: options.schedule } : {}),
							...(options.eventQueue ? { eventQueue: options.eventQueue } : {}),
							...(options.timeoutSeconds
								? { timeoutSeconds: options.timeoutSeconds }
								: {}),
							dependsOn: [...context.dependsOn, ...(files?.resources ?? [])],
							environment,
							...(options.iamStatements
								? { iamStatements: options.iamStatements }
								: {}),
						});
						runtimes[runtime.name] = {
							...realized,
							tracing: supportsTracing
								? environment.TELOS_TRACE_LOG === "1"
									? "enabled"
									: "disabled"
								: "unsupported",
							...(files
								? {
										files: {
											bucket: files.bucket,
											arn: files.arn,
											region: options.region,
										},
									}
								: {}),
						};
						details[`function.${runtime.name}`] = realized.functionName;
						details[`functionArn.${runtime.name}`] = realized.functionArn;
						if (realized.details) Object.assign(details, realized.details);
					}
					return { runtimes, details };
				}
				case "webApp": {
					const ingress = await import("./preview-ingress.ts");
					const webApps: Record<string, { url: pulumi.Output<string> }> = {};
					const previews = context.previews;
					if (previews?.url && context.plan.webApps.some((app) => app.server))
						throw new Error(
							"Server web apps require their own distribution. Drop previews.url to use per-preview distributions.",
						);
					const runtimeFor = (app: (typeof context.plan.webApps)[number]) => {
						const runtime = context.realized.runtimes[app.runtime];
						if (!runtime) {
							throw new Error(
								`Web app "${app.name}" needs runtime "${app.runtime}", which nothing realized before it.`,
							);
						}
						return runtime;
					};
					if (previews?.role === "preview" && previews.url) {
						// Attach to the base stage's front door instead of building one.
						const bucket = ingress.ingressDetail(
							previews.baseReceipt,
							"previewAssetsBucket",
						);
						const routes = ingress.ingressDetail(
							previews.baseReceipt,
							"previewRouteStore",
						);
						if (!bucket || !routes) {
							throw new Error(
								`Previews share stage "${previews.base}"'s ingress, but its receipt has none. Deploy it first: telos deploy --stage ${previews.base}`,
							);
						}
						const [only, ...rest] = context.plan.webApps;
						if (rest.length > 0) {
							throw new Error(
								`Shared preview ingress serves one web app; this app has ${context.plan.webApps.length}. Drop previews.url to give each preview its own.`,
							);
						}
						if (only) {
							webApps[only.name] = ingress.attachPreviewWebApp(scope, {
								stage: context.stage,
								assetsDirectory: join(context.buildDirectory, only.assets),
								bucket,
								routeStoreArn: routes,
								urlPattern: previews.url,
								apiUrl: runtimeFor(only).url,
							});
						}
						return { webApps, details };
					}
					for (const app of context.plan.webApps) {
						if (app.server) {
							const { packageWebServer, realizeServerWeb } = await import(
								"./server-web.ts"
							);
							const realized = realizeServerWeb(scope, {
								name: app.name,
								region: options.region,
								assets: join(context.buildDirectory, app.assets),
								artifact: await packageWebServer(context, app),
								providerArgs,
								delivery: app.server.delivery,
								api: app.api,
								apiUrl: runtimeFor(app).url,
								files: runtimeFor(app).files,
							});
							webApps[app.name] = realized;
							if (realized.tenantHandle)
								details[`webTenants.${app.name}`] = realized.tenantHandle;
							continue;
						}
						webApps[app.name] = program.realizeWebApp(scope, {
							name: app.name,
							assetsDirectory: join(context.buildDirectory, app.assets),
							api: app.api,
							spa: app.spa,
							apiUrl: runtimeFor(app).url,
						});
					}
					if (previews?.role === "base" && previews.url) {
						const [only, ...rest] = context.plan.webApps;
						if (!only || rest.length > 0) {
							throw new Error(
								`Shared preview ingress needs exactly one web app on stage "${context.stage}"; it has ${context.plan.webApps.length}.`,
							);
						}
						const domain = previewDomain(previews.url);
						const dns =
							context.dns ??
							route53({
								region: options.region,
								...(options.profile ? { profile: options.profile } : {}),
								...(options.assumeRole
									? { assumeRole: options.assumeRole }
									: {}),
							});
						const dnsContext = {
							stage: context.stage,
							prefix,
							readSecret: context.readSecret,
						};
						const zone = await dns.zone(domain, dnsContext);
						context.log(
							`preview ingress: *.${domain} in ${dns.name} zone ${zone.name}`,
						);
						const usEast1 = new awsSdk.Provider(`${prefix}-aws-us-east-1`, {
							region: "us-east-1",
							...(profile ? { profile } : {}),
						});
						const shared = ingress.realizePreviewIngress(scope, {
							application: context.plan.application,
							domain,
							dns,
							dnsContext,
							zone,
							region: options.region,
							api: only.api,
							spa: only.spa,
							usEast1,
						});
						return { webApps, details: { ...details, ...shared.details } };
					}
					return { webApps, details };
				}
			}
		},
	};
}
