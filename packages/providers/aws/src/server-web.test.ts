import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import { expect, it } from "vitest";
import { CACHING_DISABLED } from "./program.ts";
import { realizeServerWeb } from "./server-web.ts";

const planned = new Map<string, Record<string, unknown>>();
pulumi.runtime.setMocks(
	{
		newResource: ({ type, name, inputs }) => {
			planned.set(type, inputs);
			return {
				id: name,
				state: {
					...inputs,
					name,
					arn: type.startsWith("aws:s3")
						? "arn:aws:s3:::assets"
						: `arn:aws:mock:${name}`,
					result: "origin-secret",
					functionUrl: "https://example.lambda-url.us-east-1.on.aws/",
					domainName: "example.cloudfront.net",
					qualifiedArn: `arn:aws:lambda:us-east-1:123456789012:function:${name}:1`,
				},
			};
		},
		call: ({ inputs }) => inputs,
	},
	"telos",
	"test",
	true,
);

const value = <T>(output: pulumi.Output<T>) =>
	new Promise<T>((resolve) => output.apply(resolve));

it("plans private assets, a public-tag-constrained media reader, and uncached verified host delivery", async () => {
	const region = "us-east-1";
	const hosts = ["*.sites.example"];
	const web = realizeServerWeb(
		{
			prefix: "example-prod",
			provider: new aws.Provider("aws", { region }),
		},
		{
			name: "Sites",
			assets: import.meta.dirname,
			artifact: import.meta.filename,
			region,
			api: "/api",
			apiUrl: pulumi.output("https://api.example"),
			delivery: {
				tenant: {
					hosts,
					certificateArn: "arn:aws:acm:us-east-1:123456789012:certificate/test",
				},
				media: { bucket: "my-media" },
				routes: [
					{ pattern: "/assets/*", origin: "assets" },
					{
						pattern: "/media/*",
						origin: "media",
						presets: ["sm"],
						fallback: "https://example.net",
					},
					{ pattern: "/*", origin: "server" },
				],
			},
		},
	);
	expect(await value(web.url)).toBe("https://example.cloudfront.net");
	if (!web.tenantHandle) throw new Error("Missing tenant deployment handle");
	expect(JSON.parse(await value(web.tenantHandle))).toEqual({
		region,
		hosts,
		table: "example-prod-web-sites-tenants",
	});
	expect(planned.get("aws:cloudfront/distribution:Distribution")).toMatchObject(
		{
			aliases: hosts,
			defaultCacheBehavior: {
				cachePolicyId: CACHING_DISABLED,
				lambdaFunctionAssociations: [
					{
						eventType: "origin-request",
						lambdaArn:
							"arn:aws:lambda:us-east-1:123456789012:function:example-prod-web-sites-edge-bytes:1",
					},
				],
			},
			origins: [
				{ customHeaders: [{ name: "x-telos-origin", value: "origin-secret" }] },
			],
		},
	);
	expect(
		planned.get("aws:s3/bucketPublicAccessBlock:BucketPublicAccessBlock"),
	).toMatchObject({
		blockPublicAcls: true,
		blockPublicPolicy: true,
		restrictPublicBuckets: true,
	});
	const policy = String(planned.get("aws:iam/rolePolicy:RolePolicy")?.policy);
	expect(JSON.parse(policy).Statement).toContainEqual({
		Effect: "Allow",
		Action: "s3:GetObject",
		Resource: "arn:aws:s3:::my-media/media/*",
		Condition: {
			StringEquals: { "s3:ExistingObjectTag/visibility": "public" },
		},
	});
	expect(JSON.parse(policy).Statement).toContainEqual({
		Effect: "Deny",
		Action: "s3:GetObject*",
		Resource: "arn:aws:s3:::my-media/media/*",
		Condition: {
			StringNotEquals: { "s3:ExistingObjectTag/visibility": "public" },
		},
	});
	expect(JSON.parse(policy).Statement).toContainEqual({
		Effect: "Allow",
		Action: "s3:ListBucket",
		Resource: "arn:aws:s3:::my-media",
		Condition: { StringLike: { "s3:prefix": "media/*/*/*.*" } },
	});
	expect(planned.get("aws:lambda/permission:Permission")).toMatchObject({
		invokedViaFunctionUrl: true,
	});
});
