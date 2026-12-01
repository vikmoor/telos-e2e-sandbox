import * as aws from "@pulumi/aws";
import type { AwsScope } from "./program.ts";

export function realizeFileStorage(
	scope: AwsScope,
	legacyBuckets: readonly string[],
) {
	const options = { provider: scope.provider };
	const id = `${scope.prefix}-files`;
	const bucket = new aws.s3.Bucket(id, { forceDestroy: true }, options);
	const access = new aws.s3.BucketPublicAccessBlock(
		id,
		{
			bucket: bucket.id,
			blockPublicAcls: true,
			blockPublicPolicy: true,
			ignorePublicAcls: true,
			restrictPublicBuckets: true,
		},
		options,
	);
	const cors = new aws.s3.BucketCorsConfigurationV2(
		id,
		{
			bucket: bucket.id,
			corsRules: [
				{
					allowedMethods: ["POST"],
					allowedOrigins: ["*"],
					allowedHeaders: ["*"],
					maxAgeSeconds: 300,
				},
			],
		},
		options,
	);
	const lifecycle = new aws.s3.BucketLifecycleConfigurationV2(
		id,
		{
			bucket: bucket.id,
			rules: ["pending", "snapshots"].map((prefix) => ({
				id: `expire-${prefix}`,
				status: "Enabled",
				filter: { prefix: `${prefix}/` },
				expiration: { days: 2 },
			})),
		},
		options,
	);
	const iam = bucket.arn.apply((arn) => [
		{ Effect: "Allow", Action: "s3:ListBucket", Resource: arn },
		{
			Effect: "Allow",
			Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
			Resource: `${arn}/*`,
		},
		...legacyBuckets.map((bucket) => ({
			Effect: "Allow",
			Action: "s3:GetObject",
			Resource: `${arn.slice(0, arn.lastIndexOf(":") + 1)}${bucket}/media/*`,
		})),
	]);
	return {
		bucket: bucket.id,
		arn: bucket.arn,
		iam,
		resources: [access, cors, lifecycle],
	};
}
