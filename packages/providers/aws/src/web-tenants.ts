import {
	DeleteItemCommand,
	DynamoDBClient,
	PutItemCommand,
} from "@aws-sdk/client-dynamodb";
import { manageTenants } from "telos/web/tenants";

export type AwsTenantHandle = {
	readonly table: string;
	readonly region: string;
	readonly hosts: readonly string[];
};

export function awsTenants(
	handle: AwsTenantHandle,
	client = new DynamoDBClient({ region: handle.region }),
) {
	return manageTenants({
		hosts: handle.hosts,
		registry: {
			async put(host, { siteId, orgId }) {
				await client.send(
					new PutItemCommand({
						TableName: handle.table,
						Item: {
							host: { S: host },
							siteId: { S: siteId },
							orgId: { S: orgId },
						},
						ConditionExpression:
							"attribute_not_exists(host) OR (siteId = :site AND orgId = :org)",
						ExpressionAttributeValues: {
							":site": { S: siteId },
							":org": { S: orgId },
						},
					}),
				);
			},
			async remove(host, { siteId, orgId }) {
				await client.send(
					new DeleteItemCommand({
						TableName: handle.table,
						Key: { host: { S: host } },
						ConditionExpression:
							"attribute_not_exists(host) OR (siteId = :site AND orgId = :org)",
						ExpressionAttributeValues: {
							":site": { S: siteId },
							":org": { S: orgId },
						},
					}),
				);
			},
		},
	});
}
