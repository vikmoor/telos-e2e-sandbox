import { useState } from "react";
import { registry } from "~telos/browser";
import { Button, Pill, useInlineAction } from "../ui.tsx";
import { Dialog } from "../Dialog.tsx";
import { ConnectionRow } from "./ConnectionRow.tsx";
import { ProviderIcon } from "./ProviderIcon.tsx";
import { regionName } from "./accountRegions.ts";

export type WorkspaceAws = NonNullable<
	Awaited<ReturnType<typeof registry.workspaceAws>>["workspace"]
>;
export function WorkspaceAwsRow({
	workspace,
	onManage,
}: {
	readonly workspace: WorkspaceAws;
	readonly onManage: () => void;
}) {
	return (
		<ConnectionRow
			kind="aws"
			status={
				workspace.status === "healthy"
					? { tone: "ok", label: "Access checked" }
					: { tone: "warn", label: "Needs attention" }
			}
			action={{ label: "Manage workspace AWS", text: "Manage", onClick: onManage }}
		>
			<strong>Workspace AWS</strong>
			<span>AWS · {workspace.account}</span>
			<span title={regionName(workspace.region)}>{workspace.region} · Workspace host</span>
		</ConnectionRow>
	);
}
export function ManageWorkspaceAws({
	initial,
	onClose,
	onChange,
}: {
	readonly initial: WorkspaceAws;
	readonly onClose: () => void;
	readonly onChange: () => void;
}) {
	const [workspace, setWorkspace] = useState(initial);
	const { busy, run, errorView } = useInlineAction();
	const check = () =>
		run(async () => {
			const result = await registry.workspaceAws();
			if (!result.workspace)
				throw new Error("This workspace no longer has an AWS host configured.");
			setWorkspace(result.workspace);
			onChange();
		});
	const base = `https://${workspace.region}.console.aws.amazon.com`;
	const roleName = workspace.roleArn?.split(":role/")[1];
	return (
		<Dialog
			title="Manage workspace AWS"
			subtitle="The AWS account hosting this workspace."
			busy={busy}
			dirty={false}
			onClose={onClose}
		>
			{() => (
				<div className="integration-modal-body">
					<div className="integration-summary">
						<ProviderIcon kind="aws" />
						<div>
							<strong>{workspace.account}</strong>
							<span>
								{regionName(workspace.region)} · {workspace.region}
							</span>
						</div>
						<Pill>Workspace host</Pill>
					</div>
					<p className="small muted">
						Hosts the Telos console and workspace storage. Projects use this account by default;
						choosing another AWS connection for a project does not move the workspace.
					</p>
					<section className="github-detail-section">
						<div className="workspace-access-heading">
							<h3>Access</h3>
							<Button disabled={busy} onClick={() => void check()}>
								{busy ? "Checking…" : "Check access"}
							</Button>
						</div>
						<div aria-live="polite">
							<ul className="workspace-access-checks">
								{workspace.checks.map((check, index) => (
									<li key={`${check.name}-${index}`}>
										<div>
											<strong>{check.name}</strong>
											<span>{check.detail}</span>
										</div>
										<Pill tone={check.ok ? "ok" : "warn"}>{check.ok ? "Passed" : "Failed"}</Pill>
									</li>
								))}
							</ul>
							<p className="small muted">
								Checked {new Date(workspace.checkedAt).toLocaleString()}. These checks cover
								identity and workspace storage, not every permission a project deployment may
								need.
							</p>
						</div>
						{errorView}
					</section>
					<section className="integration-details">
						<h3>AWS settings</h3>
						<dl>
							<dt>Console role</dt>
							<dd>{workspace.roleArn ?? "Unavailable until identity check succeeds"}</dd>
							<dt>State bucket</dt>
							<dd>{workspace.bucket}</dd>
						</dl>
						<div className="github-actions">
							{roleName && (
								<a
									href={`https://console.aws.amazon.com/iam/home#/roles/details/${encodeURIComponent(roleName)}`}
									target="_blank"
									rel="noreferrer"
								>
									Manage IAM role ↗
								</a>
							)}
							<a
								href={`${base}/s3/buckets/${encodeURIComponent(workspace.bucket)}?region=${workspace.region}`}
								target="_blank"
								rel="noreferrer"
							>
								Open state bucket ↗
							</a>
							<a
								href={`${base}/kms/home?region=${workspace.region}#/kms/keys`}
								target="_blank"
								rel="noreferrer"
							>
								Manage encryption keys ↗
							</a>
						</div>
					</section>
					<p className="small muted">
						The workspace host is set during installation. Moving it to another account requires a
						workspace migration.
					</p>
				</div>
			)}
		</Dialog>
	);
}
