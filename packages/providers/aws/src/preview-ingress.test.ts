import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as awsSdk from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { route53 } from "./dns.ts";
import {
	attachPreviewWebApp,
	edgeFunctionCode,
	ingressDetail,
	realizePreviewIngress,
	routerCode,
} from "./preview-ingress.ts";

type Recorded = {
	readonly type: string;
	readonly name: string;
	readonly inputs: Record<string, unknown>;
};
const resources: Recorded[] = [];
const invokes: { token: string; inputs: Record<string, unknown> }[] = [];

pulumi.runtime.setMocks({
	newResource: (args) => {
		resources.push({ type: args.type, name: args.name, inputs: args.inputs });
		return {
			id: `${args.name}-id`,
			state: {
				...args.inputs,
				arn: `arn:aws:mock:${args.name}`,
				name: args.name,
				fqdn: "_abc.preview.shop.example.com",
				functionUrl: "https://router123.lambda-url.us-east-2.on.aws/",
				domainName: "d222.cloudfront.net",
				bucketRegionalDomainName: "assets.s3.us-east-2.amazonaws.com",
				certificateArn: `arn:aws:acm:${args.name}`,
				domainValidationOptions: [
					{
						resourceRecordName: "_abc.preview.shop.example.com.",
						resourceRecordType: "CNAME",
						resourceRecordValue: "_def.acm-validations.aws.",
					},
				],
			},
		};
	},
	call: (args) => {
		invokes.push({ token: args.token, inputs: args.inputs });
		if (args.token.includes("getZone")) {
			if (args.inputs.name !== "example.com") throw new Error("no such zone");
			return { ...args.inputs, zoneId: "ZEXAMPLE", id: "ZEXAMPLE" };
		}
		return args.inputs;
	},
});

let scratch: string;
beforeAll(() => {
	scratch = mkdtempSync(join(tmpdir(), "telos-aws-preview-"));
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
const provider = () =>
	new awsSdk.Provider("shop-dev-aws", { region: "us-east-2" });

describe("realizePreviewIngress", () => {
	it("builds the wildcard front door the base stage owns and records where it is", async () => {
		resources.length = 0;
		const scope = { prefix: "shop-dev", provider: provider() };
		const usEast1 = new awsSdk.Provider("shop-dev-aws-us-east-1", {
			region: "us-east-1",
		});
		const ingress = realizePreviewIngress(scope, {
			application: "shop",
			domain: "preview.shop.example.com",
			dns: route53({ region: "us-east-2" }),
			dnsContext: { stage: "dev", prefix: "shop-dev", readSecret: () => "" },
			zone: { id: "ZEXAMPLE", name: "example.com" },
			region: "us-east-2",
			api: "/api",
			spa: true,
			usEast1,
		});
		await settle();
		const [cert] = ofType("aws:acm/certificate:Certificate");
		expect(cert?.inputs.domainName).toBe("*.preview.shop.example.com");
		expect(cert?.inputs.validationMethod).toBe("DNS");
		const records = ofType("aws:route53/record:Record");
		expect(
			records.map((record) => [
				record.inputs.zoneId,
				record.inputs.name,
				record.inputs.type,
				(record.inputs.records as string[])[0],
			]),
		).toEqual([
			[
				"ZEXAMPLE",
				"_abc.preview.shop.example.com.",
				"CNAME",
				"_def.acm-validations.aws.",
			],
			[
				"ZEXAMPLE",
				"*.preview.shop.example.com",
				"CNAME",
				"d222.cloudfront.net",
			],
		]);
		const [cdn] = ofType("aws:cloudfront/distribution:Distribution");
		expect(cdn?.inputs.aliases).toEqual(["*.preview.shop.example.com"]);
		expect(cdn?.inputs.waitForDeployment).toBe(false);
		expect(
			(cdn?.inputs.viewerCertificate as { sslSupportMethod: string })
				.sslSupportMethod,
		).toBe("sni-only");
		const origins = cdn?.inputs.origins as {
			originId: string;
			domainName: string;
		}[];
		expect(origins.map((origin) => origin.originId)).toEqual([
			"assets",
			"router",
		]);
		expect(origins[1]?.domainName).toBe(
			"router123.lambda-url.us-east-2.on.aws",
		);
		const behaviors = cdn?.inputs.orderedCacheBehaviors as {
			pathPattern: string;
			targetOriginId: string;
		}[];
		expect(behaviors.map((b) => [b.pathPattern, b.targetOriginId])).toEqual([
			["/api/*", "router"],
		]);
		const [edge] = ofType("aws:cloudfront/function:Function");
		expect(edge?.inputs.keyValueStoreAssociations).toEqual([
			"arn:aws:mock:shop-dev-preview-routes",
		]);
		expect(edge?.inputs.code).toContain('const API = "/api"');
		const [router] = ofType("aws:lambda/function:Function");
		expect(
			(router?.inputs.environment as { variables: Record<string, string> })
				.variables.TELOS_ORIGIN_SUFFIX,
		).toBe(".lambda-url.us-east-2.on.aws");
		expect(ofType("aws:cloudfront/keyValueStore:KeyValueStore")).toHaveLength(
			1,
		);
		expect(await value(pulumi.output(ingress.details))).toEqual({
			previewDomain: "preview.shop.example.com",
			previewAssetsBucket: "shop-dev-preview-assets-id",
			previewRouteStore: "arn:aws:mock:shop-dev-preview-routes",
			previewDistribution: "shop-dev-preview-cdn-id",
		});
	});
});

describe("attachPreviewWebApp", () => {
	it("uploads under the stage prefix, registers one route, and answers with the pattern URL", async () => {
		resources.length = 0;
		const scope = { prefix: "shop-pr-42", provider: provider() };
		const webApp = attachPreviewWebApp(scope, {
			stage: "pr-42",
			assetsDirectory: join(scratch, "web"),
			bucket: "shop-dev-preview-assets-id",
			routeStoreArn: "arn:aws:mock:routes",
			urlPattern: "https://{stage}.preview.shop.example.com",
			apiUrl: pulumi.output("https://pr42abc.lambda-url.us-east-2.on.aws/"),
		});
		await settle();
		const objects = ofType("aws:s3/bucketObject:BucketObject");
		expect(
			objects.map((object) => [object.inputs.bucket, object.inputs.key]),
		).toEqual([
			["shop-dev-preview-assets-id", "pr-42/assets/app.js"],
			["shop-dev-preview-assets-id", "pr-42/index.html"],
		]);
		const [route] = ofType("aws:cloudfront/keyvaluestoreKey:KeyvaluestoreKey");
		expect(route?.inputs).toMatchObject({
			keyValueStoreArn: "arn:aws:mock:routes",
			key: "pr-42",
			value: "pr42abc.lambda-url.us-east-2.on.aws",
		});
		expect(ofType("aws:cloudfront/distribution:Distribution")).toHaveLength(0);
		expect(ofType("aws:s3/bucket:Bucket")).toHaveLength(0);
		expect(await value(webApp.url)).toBe(
			"https://pr-42.preview.shop.example.com",
		);
	});

	it("reads ingress details from a base receipt whichever way they were prefixed", () => {
		const base = {
			version: 1 as const,
			application: "shop",
			stage: "dev",
			target: { kind: "environment", name: "dev" } as const,
			provider: "neon+aws",
			deployedAt: "",
			catalogFingerprint: "",
			runtimes: [],
			databases: [],
			webApps: [],
		};
		expect(
			ingressDetail(
				{ ...base, details: { "aws.previewAssetsBucket": "b1" } },
				"previewAssetsBucket",
			),
		).toBe("b1");
		expect(
			ingressDetail(
				{ ...base, details: { previewAssetsBucket: "b2" } },
				"previewAssetsBucket",
			),
		).toBe("b2");
		expect(ingressDetail(undefined, "previewAssetsBucket")).toBeUndefined();
	});
});

describe("edge function", () => {
	it("routes API calls to the router path and everything else under the stage", () => {
		const code = edgeFunctionCode({ api: "/api", spa: true });
		expect(code).toContain("kvs.get(stage)");
		expect(code).toContain('"/__telos"');
		expect(code).toContain("'/index.html'");
		expect(code).toContain("statusCode: 404");
	});
});

describe("router", () => {
	async function load() {
		const path = join(scratch, `router-${Date.now()}.mjs`);
		writeFileSync(path, routerCode());
		return (await import(path)) as {
			handler: (event: unknown) => Promise<{
				statusCode: number;
				headers: Record<string, string>;
				cookies?: string[];
				body: string;
				isBase64Encoded?: boolean;
			}>;
		};
	}
	const event = (overrides: Record<string, unknown>) => ({
		rawPath: "/__telos/pr42abc.lambda-url.us-east-2.on.aws/products",
		rawQueryString: "limit=2",
		headers: { host: "d222.cloudfront.net", accept: "application/json" },
		requestContext: { http: { method: "GET" } },
		...overrides,
	});

	it("proxies to the encoded host and returns the response base64-encoded", async () => {
		process.env.TELOS_ORIGIN_SUFFIX = ".lambda-url.us-east-2.on.aws";
		const seen: { url: string; init: RequestInit }[] = [];
		const original = globalThis.fetch;
		globalThis.fetch = (async (
			url: string | URL | Request,
			init?: RequestInit,
		) => {
			seen.push({ url: String(url), init: init ?? {} });
			return new Response('{"products":[]}', {
				status: 200,
				headers: {
					"content-type": "application/json",
					"set-cookie": "a=1; Path=/",
					"content-encoding": "gzip",
				},
			});
		}) as typeof fetch;
		try {
			const { handler } = await load();
			const response = await handler(event({}));
			expect(seen[0]?.url).toBe(
				"https://pr42abc.lambda-url.us-east-2.on.aws/products?limit=2",
			);
			expect(
				(seen[0]?.init.headers as Record<string, string>).host,
			).toBeUndefined();
			expect((seen[0]?.init.headers as Record<string, string>).accept).toBe(
				"application/json",
			);
			expect(response.statusCode).toBe(200);
			expect(response.headers["content-type"]).toBe("application/json");
			expect(response.headers["content-encoding"]).toBeUndefined();
			expect(response.cookies).toEqual(["a=1; Path=/"]);
			expect(Buffer.from(response.body, "base64").toString()).toBe(
				'{"products":[]}',
			);

			const forbidden = await handler(
				event({ rawPath: "/__telos/evil.example.com/x" }),
			);
			expect(forbidden.statusCode).toBe(403);
			const missing = await handler(event({ rawPath: "/nope" }));
			expect(missing.statusCode).toBe(404);
		} finally {
			globalThis.fetch = original;
		}
	});
});
