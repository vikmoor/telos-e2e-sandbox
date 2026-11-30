import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
	renderAwsHost,
} from "./host.ts";

export type AwsSchedule = {
	readonly expression: string;
	readonly path: string;
	readonly secret: string;
};
export type AwsProviderOptions = {
	/** Invoke an internal POST endpoint periodically, authenticated using a declared secret. */
	readonly schedule?: AwsSchedule;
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
): Promise<string> {
	const part = runtime ? `-${runtime}` : "";
	const directory = join(context.stageDirectory, `lambda${part}`);
	rmSync(directory, { recursive: true, force: true });
	mkdirSync(directory, { recursive: true });
	const source = join(context.stageDirectory, `lambda-entry${part}.ts`);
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
			" if (!event.requestContext && event.source === 'telos.jobs') return app.jobs?.drain({ maxJobs: 100, budgetMs: Math.max(1, context.getRemainingTimeInMillis() - 5000) });",
			" if (!event.requestContext && event.source === 'telos.schedule') {",
			"  const key = JSON.parse(process.env.TELOS_BINDINGS ?? '{}').secrets?.[event.secret];",
			"  if (!key || typeof event.path !== 'string' || !event.path.startsWith('/')) throw new Error('Invalid schedule');",
			"  const response = await fetch(new Request('http://internal' + event.path, { method: 'POST', headers: { 'x-telos-schedule-key': key } }));",
			"  if (!response.ok) throw new Error('Scheduled invocation failed: ' + response.status);",
			"  return await response.text();",
			" }",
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
		external: ["@aws-sdk/client-lambda"],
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
		supports: ["database", "runtime", "webApp"],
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
			const scope = {
				prefix,
				provider: new awsSdk.Provider(
					`${prefix}-aws-${context.kind}${context.group ? `-${context.group}` : ""}`,
					{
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
					},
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
				case "runtime": {
					const runtimes: Record<string, { url: pulumi.Output<string> }> = {};
					for (const runtime of context.plan.runtimes) {
						const split = context.plan.runtimes.length > 1;
						const lambdaDirectory = await bundleLambda(
							context,
							runtime.entry,
							split ? runtime.name : undefined,
						);
						const realized = program.realizeRuntime(scope, {
							...(split
								? { peers: context.plan.runtimes.map((each) => each.name) }
								: {}),
							background: context.plan.databases.some(
								(db) => db.name === JOBS_DATABASE,
							),
							name: runtime.name,
							lambdaDirectory,
							secrets: context.secrets,
							databases: context.realized.databases,
							memoryMb: options.memoryMb ?? 512,
							...(options.schedule ? { schedule: options.schedule } : {}),
							...(options.timeoutSeconds
								? { timeoutSeconds: options.timeoutSeconds }
								: {}),
							dependsOn: context.dependsOn,
							...(options.environment
								? { environment: options.environment }
								: {}),
							...(options.iamStatements
								? { iamStatements: options.iamStatements }
								: {}),
						});
						runtimes[runtime.name] = realized;
						details[`function.${runtime.name}`] = realized.functionName;
					}
					return { runtimes, details };
				}
				case "webApp": {
					const ingress = await import("./preview-ingress.ts");
					const webApps: Record<string, { url: pulumi.Output<string> }> = {};
					const previews = context.previews;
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
