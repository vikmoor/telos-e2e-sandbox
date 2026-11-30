import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AwsHostOptions } from "@telos/provider-aws/host";
import { withWorkspaceLock, writeFileAtomic } from "./local-lock.ts";

type WorkspaceBinding = Omit<AwsHostOptions, "clients">;

function bindingPath(root: string): string {
	return join(root, ".telos", "workspace.json");
}

function readBinding(root: string): string | undefined {
	try {
		return readFileSync(bindingPath(root), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function loadWorkspaceBinding(root: string) {
	const environment = process.env.TELOS_WORKSPACE;
	const raw = environment || readBinding(root);
	if (raw === undefined) return undefined;
	const source = environment ? "TELOS_WORKSPACE" : bindingPath(root);
	const invalid = () =>
		new Error(
			`${source} must be a JSON workspace binding with an AWS account and region.`,
		);
	let binding: WorkspaceBinding;
	try {
		binding = JSON.parse(raw);
	} catch {
		throw invalid();
	}
	if (
		typeof binding?.account !== "string" ||
		!/^\d{12}$/u.test(binding.account) ||
		typeof binding.region !== "string" ||
		!binding.region.trim() ||
		[binding.bucket, binding.kmsAlias, binding.profile].some(
			(value) => value !== undefined && typeof value !== "string",
		)
	)
		throw invalid();
	const { awsHost } = await import("@telos/provider-aws/host");
	const { account, region, bucket, kmsAlias, profile } = binding;
	return awsHost({
		account,
		region,
		...(bucket !== undefined ? { bucket } : {}),
		...(kmsAlias !== undefined ? { kmsAlias } : {}),
		...(profile !== undefined ? { profile } : {}),
	});
}

export async function saveWorkspaceBinding(
	root: string,
	binding: WorkspaceBinding,
	force: boolean,
): Promise<void> {
	await withWorkspaceLock(root, () => {
		if (!force && readBinding(root) !== undefined)
			throw new Error(
				"This checkout already has a workspace binding. Pass --force to replace it.",
			);
		writeFileAtomic(
			bindingPath(root),
			`${JSON.stringify(binding, null, "\t")}\n`,
		);
	});
}
