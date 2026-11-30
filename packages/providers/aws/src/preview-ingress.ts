import { extname, relative } from "node:path";
import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import type {
	DeploymentReceipt,
	DnsContext,
	DnsProvider,
	DnsZone,
} from "telos/platform";
import { previewUrl } from "telos/platform";
import {
	ALL_VIEWER_EXCEPT_HOST,
	type AwsScope,
	CACHING_DISABLED,
	CACHING_OPTIMIZED,
	CONTENT_TYPES,
	walk,
} from "./program.ts";

/** Path prefix the edge function rewrites API requests to, inside the API behavior, so the router knows the target host. */
const ROUTER_PATH = "/__telos";

/** Receipt detail keys the base stage records and a preview reads back. */
export const INGRESS_DETAILS = {
	domain: "previewDomain",
	bucket: "previewAssetsBucket",
	routes: "previewRouteStore",
	distribution: "previewDistribution",
} as const;

/**
 * The viewer-request function on the shared distribution. The first host
 * label is the stage. API requests become `/__telos/<api host>/<path>` for
 * the router origin; everything else becomes `/<stage>/<path>` in the shared
 * assets bucket, with the SPA fallback to the stage's index.html. An unknown
 * stage is answered at the edge.
 */
export function edgeFunctionCode(options: {
	readonly api: string;
	readonly spa: boolean;
}): string {
	return `import cf from 'cloudfront';
const kvs = cf.kvs();
const API = ${JSON.stringify(options.api)};
const SPA = ${options.spa ? "true" : "false"};
async function handler(event) {
  var r = event.request;
  var stage = r.headers.host.value.split('.')[0];
  var target;
  try { target = await kvs.get(stage); } catch (e) {
    return { statusCode: 404, statusDescription: 'Not Found',
      headers: { 'content-type': { value: 'text/plain; charset=utf-8' }, 'cache-control': { value: 'no-store' } },
      body: 'No preview named ' + stage + '. It may have been destroyed or expired.' };
  }
  if (r.uri === API || r.uri.indexOf(API + '/') === 0) {
    r.uri = ${JSON.stringify(ROUTER_PATH)} + '/' + target + (r.uri.slice(API.length) || '/');
    return r;
  }
  var uri = r.uri;
  var last = uri.substring(uri.lastIndexOf('/') + 1);
  if (uri === '/' || (SPA && last.indexOf('.') === -1)) uri = '/index.html';
  r.uri = '/' + stage + uri;
  return r;
}
`;
}

/**
 * The router Lambda behind the shared distribution's API behavior. It
 * proxies `/__telos/<host>/<path>` to `https://<host>/<path>`, only for
 * hosts under the allowed suffix (Lambda function URLs in this region).
 */
export function routerCode(): string {
	return `const HOP = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "expect"]);
const DROP = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"]);
export const handler = async (event) => {
  const match = /^\\/__telos\\/([^/]+)(\\/.*)?$/.exec(event.rawPath || "");
  const text = (statusCode, body) => ({ statusCode, headers: { "content-type": "text/plain; charset=utf-8" }, body });
  if (!match) return text(404, "No preview route.");
  const host = match[1];
  if (!host.endsWith(process.env.TELOS_ORIGIN_SUFFIX)) return text(403, "Refusing to proxy outside the preview origins.");
  const query = event.rawQueryString ? "?" + event.rawQueryString : "";
  const url = "https://" + host + (match[2] || "/") + query;
  const headers = {};
  for (const [name, value] of Object.entries(event.headers || {})) if (!HOP.has(name.toLowerCase())) headers[name] = value;
  const method = event.requestContext.http.method;
  const body = event.body === undefined || method === "GET" || method === "HEAD"
    ? undefined
    : event.isBase64Encoded ? Buffer.from(event.body, "base64") : event.body;
  const response = await fetch(url, { method, headers, body, redirect: "manual" });
  const out = {};
  response.headers.forEach((value, name) => { if (!DROP.has(name)) out[name] = value; });
  return {
    statusCode: response.status,
    headers: out,
    cookies: response.headers.getSetCookie(),
    body: Buffer.from(await response.arrayBuffer()).toString("base64"),
    isBase64Encoded: true,
  };
};
`;
}

export type IngressInputs = {
	readonly application: string;
	/** Everything after `{stage}.` in the URL pattern; the wildcard covers it. */
	readonly domain: string;
	/** Who holds the zone and creates the two records: the wildcard and the certificate validation. */
	readonly dns: DnsProvider;
	readonly dnsContext: DnsContext;
	readonly zone: DnsZone;
	readonly region: string;
	/** The one web app previews expose: its API prefix and SPA fallback. */
	readonly api: string;
	readonly spa: boolean;
	/** For the certificate, which CloudFront requires in us-east-1. */
	readonly usEast1: aws.Provider;
};

export type Ingress = {
	readonly details: Readonly<Record<string, pulumi.Input<string>>>;
};

/**
 * The shared front door the base stage owns: a wildcard certificate and DNS
 * record, one distribution, a route store keyed by stage, the assets bucket
 * previews upload into, and the router that forwards API calls to each
 * preview's runtime. Previews only add keys and objects to it.
 */
export function realizePreviewIngress(
	scope: AwsScope,
	inputs: IngressInputs,
): Ingress {
	const options = { provider: scope.provider };
	const id = `${scope.prefix}-preview`;
	const wildcard = `*.${inputs.domain}`;

	const certificate = new aws.acm.Certificate(
		`${id}-cert`,
		{ domainName: wildcard, validationMethod: "DNS" },
		{ provider: inputs.usEast1 },
	);
	const validationOption = certificate.domainValidationOptions.apply((all) => {
		const [first] = all;
		if (!first)
			throw new Error(`Certificate for ${wildcard} offered no DNS validation.`);
		return first;
	});
	const validation = inputs.dns.record(
		`${id}-cert-validation`,
		{
			zone: inputs.zone,
			name: validationOption.resourceRecordName,
			type: validationOption.resourceRecordType,
			value: validationOption.resourceRecordValue,
		},
		inputs.dnsContext,
	);
	const validated = new aws.acm.CertificateValidation(
		`${id}-cert-validated`,
		{
			certificateArn: certificate.arn,
			validationRecordFqdns: [validation.fqdn],
		},
		{ provider: inputs.usEast1 },
	);

	const bucket = new aws.s3.Bucket(
		`${id}-assets`,
		{ forceDestroy: true },
		options,
	);
	const access = new aws.cloudfront.OriginAccessControl(
		`${id}-oac`,
		{
			originAccessControlOriginType: "s3",
			signingBehavior: "always",
			signingProtocol: "sigv4",
		},
		options,
	);

	const routes = new aws.cloudfront.KeyValueStore(
		`${id}-routes`,
		{
			comment: `telos ${inputs.application} preview routes: stage -> api host`,
		},
		options,
	);
	const edge = new aws.cloudfront.Function(
		`${id}-edge`,
		{
			runtime: "cloudfront-js-2.0",
			code: edgeFunctionCode({ api: inputs.api, spa: inputs.spa }),
			keyValueStoreAssociations: [routes.arn],
		},
		options,
	);

	const role = new aws.iam.Role(
		`${id}-router-role`,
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
		`${id}-router-logs`,
		{
			role: role.name,
			policyArn:
				"arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
		},
		options,
	);
	const router = new aws.lambda.Function(
		`${id}-router`,
		{
			runtime: "nodejs22.x",
			handler: "index.handler",
			role: role.arn,
			code: new pulumi.asset.AssetArchive({
				"index.mjs": new pulumi.asset.StringAsset(routerCode()),
			}),
			memorySize: 256,
			timeout: 30,
			environment: {
				variables: {
					TELOS_ORIGIN_SUFFIX: `.lambda-url.${inputs.region}.on.aws`,
				},
			},
		},
		options,
	);
	const routerUrl = new aws.lambda.FunctionUrl(
		`${id}-router-url`,
		{
			functionName: router.name,
			authorizationType: "NONE",
			invokeMode: "BUFFERED",
		},
		options,
	);
	new aws.lambda.Permission(
		`${id}-router-public`,
		{
			action: "lambda:InvokeFunctionUrl",
			function: router.name,
			principal: "*",
			functionUrlAuthType: "NONE",
		},
		{ ...options, dependsOn: [routerUrl] },
	);

	const distribution = new aws.cloudfront.Distribution(
		`${id}-cdn`,
		{
			enabled: true,
			waitForDeployment: false,
			aliases: [wildcard],
			origins: [
				{
					originId: "assets",
					domainName: bucket.bucketRegionalDomainName,
					originAccessControlId: access.id,
				},
				{
					originId: "router",
					domainName: routerUrl.functionUrl.apply(
						(value) => new URL(value).hostname,
					),
					customOriginConfig: {
						httpPort: 80,
						httpsPort: 443,
						originProtocolPolicy: "https-only",
						originSslProtocols: ["TLSv1.2"],
					},
				},
			],
			defaultCacheBehavior: {
				targetOriginId: "assets",
				viewerProtocolPolicy: "redirect-to-https",
				allowedMethods: ["GET", "HEAD", "OPTIONS"],
				cachedMethods: ["GET", "HEAD"],
				cachePolicyId: CACHING_OPTIMIZED,
				compress: true,
				functionAssociations: [
					{ eventType: "viewer-request", functionArn: edge.arn },
				],
			},
			orderedCacheBehaviors: [
				{
					// Matched on the request as it arrives: CloudFront chooses the
					// behavior before the edge function rewrites the URI for the router.
					pathPattern: `${inputs.api}/*`,
					targetOriginId: "router",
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
						{ eventType: "viewer-request", functionArn: edge.arn },
					],
				},
			],
			restrictions: { geoRestriction: { restrictionType: "none" } },
			viewerCertificate: {
				acmCertificateArn: validated.certificateArn,
				sslSupportMethod: "sni-only",
				minimumProtocolVersion: "TLSv1.2_2021",
			},
		},
		options,
	);
	new aws.s3.BucketPolicy(
		`${id}-assets-policy`,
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
	// A CNAME rather than a Route 53 alias so any DNS provider can hold it; the name is never an apex.
	inputs.dns.record(
		`${id}-wildcard`,
		{
			zone: inputs.zone,
			name: wildcard,
			type: "CNAME",
			value: distribution.domainName,
		},
		inputs.dnsContext,
	);
	return {
		details: {
			[INGRESS_DETAILS.domain]: inputs.domain,
			[INGRESS_DETAILS.bucket]: bucket.id,
			[INGRESS_DETAILS.routes]: routes.arn,
			[INGRESS_DETAILS.distribution]: distribution.id,
		},
	};
}

/** A detail from the base stage's receipt, whichever way the receipt prefixed it. */
export function ingressDetail(
	base: DeploymentReceipt | undefined,
	key: (typeof INGRESS_DETAILS)[keyof typeof INGRESS_DETAILS],
): string | undefined {
	return base?.details?.[key] ?? base?.details?.[`aws.${key}`];
}

export type AttachInputs = {
	readonly stage: string;
	readonly assetsDirectory: string;
	/** The base stage's shared assets bucket. */
	readonly bucket: string;
	/** The base stage's route store. */
	readonly routeStoreArn: string;
	readonly urlPattern: string;
	/** This preview's runtime URL, which the router will proxy to. */
	readonly apiUrl: pulumi.Output<string>;
};

/**
 * A preview's share of the front door: its assets under `<stage>/` in the
 * shared bucket and one route entry. Both belong to the preview's stack, so
 * destroy removes them and nothing else.
 */
export function attachPreviewWebApp(
	scope: AwsScope,
	inputs: AttachInputs,
): { readonly url: pulumi.Output<string> } {
	const options = { provider: scope.provider };
	const id = `${scope.prefix}-web`;
	for (const file of walk(inputs.assetsDirectory)) {
		const key = relative(inputs.assetsDirectory, file).split("\\").join("/");
		new aws.s3.BucketObject(
			`${id}-${key.replace(/[^A-Za-z0-9._-]/gu, "_")}`,
			{
				bucket: inputs.bucket,
				key: `${inputs.stage}/${key}`,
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
	new aws.cloudfront.KeyvaluestoreKey(
		`${id}-route`,
		{
			keyValueStoreArn: inputs.routeStoreArn,
			key: inputs.stage,
			value: inputs.apiUrl.apply((value) => new URL(value).hostname),
		},
		options,
	);
	return { url: pulumi.output(previewUrl(inputs.urlPattern, inputs.stage)) };
}
