import type { StateLocation } from "telos/platform";
import type { AwsAccess, AwsIdentity, WorkspaceAws } from "./aws.port.ts";

/** In-memory AWS: a role can be assumed once its external id has been added to `acceptExternalIds`. */
export class FakeAwsAccess implements AwsAccess {
	workspaceDetails: WorkspaceAws | null = {
		account: "111111111111",
		region: "us-east-2",
		bucket: "telos-111111111111-us-east-2",
	};
	workspace() {
		return this.workspaceDetails;
	}

	published = new Map<string, string>();
	acceptExternalIds = new Set<string>();
	managedStateObjects = new Map<string, string>();

	async identity() {
		return {
			account: "111111111111",
			arn: "arn:aws:sts::111111111111:assumed-role/console-role/lambda",
			roleArn: "arn:aws:iam::111111111111:role/console-role",
		};
	}

	async assumeRole(roleArn: string, externalId: string): Promise<AwsIdentity> {
		if (!this.acceptExternalIds.has(externalId))
			throw new Error("AccessDenied: not authorized to assume role");
		const account = /::(\d+):/u.exec(roleArn)?.[1] ?? "000000000000";
		return {
			account,
			arn: `arn:aws:sts::${account}:assumed-role/telos-link/verify`,
		};
	}

	deleted: { roleArn: string; region: string; stackName: string }[] = [];
	deleteOutcome: "deleted" | "deleting" | "missing" = "deleted";

	async deleteStack(
		roleArn: string,
		externalId: string,
		region: string,
		stackName: string,
	) {
		if (!this.acceptExternalIds.has(externalId))
			throw new Error("AccessDenied: not authorized to assume role");
		this.deleted.push({ roleArn, region, stackName });
		return this.deleteOutcome;
	}

	async publish(
		key: string,
		body: string,
		_contentType: string,
		seconds: number,
	): Promise<string> {
		this.published.set(key, body);
		return `https://bucket.s3.amazonaws.com/${key}?X-Amz-Expires=${seconds}`;
	}

	async managedStateLocation(
		workspaceId: string,
		project: string,
		stage: string,
	): Promise<Omit<StateLocation, "readObject">> {
		return {
			backendUrl: `s3://telos-managed-state/workspaces/${workspaceId}/state/${project}/${stage}?region=us-east-2`,
			secretsProvider: "awskms://alias/telos-state?region=us-east-2",
			env: {
				AWS_REGION: "us-east-2",
				AWS_ACCESS_KEY_ID: `ASIA_${workspaceId}`,
				AWS_SECRET_ACCESS_KEY: "scoped-secret",
				AWS_SESSION_TOKEN: `scoped-token-${workspaceId}-${project}-${stage}`,
			},
		};
	}

	async readManagedStateObject(
		workspaceId: string,
		project: string,
		stage: string,
		key: string,
	): Promise<string | undefined> {
		return this.managedStateObjects.get(
			`workspaces/${workspaceId}/state/${project}/${stage}/${key}`,
		);
	}

	async forgetManagedState(
		workspaceId: string,
		project: string,
		stage: string,
	): Promise<void> {
		const prefix = `workspaces/${workspaceId}/state/${project}/${stage}/`;
		for (const key of [...this.managedStateObjects.keys()]) {
			if (key.startsWith(prefix)) this.managedStateObjects.delete(key);
		}
	}

	async exportManagedState(
		workspaceId: string,
	): Promise<Readonly<Record<string, string>>> {
		const prefix = `workspaces/${workspaceId}/state/`;
		const out: Record<string, string> = {};
		for (const [key, value] of this.managedStateObjects) {
			if (key.startsWith(prefix)) out[key.slice(prefix.length)] = value;
		}
		return out;
	}
}
