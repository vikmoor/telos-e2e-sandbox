import type { StateLocation } from "telos/platform";
import { port } from "telos/port";

export type AwsIdentity = {
	readonly account: string;
	readonly arn: string;
};

export type WorkspaceAws = {
	readonly account: string;
	readonly region: string;
	readonly bucket: string;
};

/** What the console does in AWS on its own behalf: who it is, roles it may assume, template publishing, and Telos-managed Pulumi state isolation. */
export interface AwsAccess {
	workspace(): WorkspaceAws | null;
	/** The console's own identity, and the IAM role behind it that other accounts can trust. */
	identity(): Promise<AwsIdentity & { readonly roleArn: string }>;
	/** Assume a role in another account; throws when the trust is not there. */
	assumeRole(roleArn: string, externalId: string): Promise<AwsIdentity>;
	/**
	 * Delete a CloudFormation stack in another account by assuming a role
	 * there, and wait briefly for it. "deleting" means it was still going
	 * when the wait ran out.
	 */
	deleteStack(
		roleArn: string,
		externalId: string,
		region: string,
		stackName: string,
	): Promise<"deleted" | "deleting" | "missing">;
	/** Write an object into the console's bucket and hand back a URL good for `seconds`. */
	publish(
		key: string,
		body: string,
		contentType: string,
		seconds: number,
	): Promise<string>;
	/** Issue a strictly workspace-and-stage-scoped StateLocation (via STS inline session policy) for Telos-managed Pulumi state. */
	managedStateLocation?(
		workspaceId: string,
		project: string,
		stage: string,
	): Promise<Omit<StateLocation, "readObject">>;
	/** Read one state object from Telos-managed state storage. */
	readManagedStateObject?(
		workspaceId: string,
		project: string,
		stage: string,
		key: string,
	): Promise<string | undefined>;
	/** Remove all state objects for one stage in Telos-managed state storage. */
	forgetManagedState?(
		workspaceId: string,
		project: string,
		stage: string,
	): Promise<void>;
	/** Export all Telos-managed state objects for a workspace as a relative-key -> content map. */
	exportManagedState?(
		workspaceId: string,
	): Promise<Readonly<Record<string, string>>>;
}

export const awsAccess = port<AwsAccess>("AwsAccess", {
	default: async () => new (await import("./aws.sdk.ts")).SdkAwsAccess(),
	local: async () => {
		if (
			process.env.TELOS_MANAGED_STATE_BUCKET ||
			process.env.TELOS_ASSETS_BUCKET ||
			process.env.TELOS_CONSOLE_HOST
		)
			return new (await import("./aws.sdk.ts")).SdkAwsAccess();
		const local = new (await import("./aws.fake.ts")).FakeAwsAccess();
		local.workspaceDetails = null;
		return local;
	},
	test: async () => new (await import("./aws.fake.ts")).FakeAwsAccess(),
});
