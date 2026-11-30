import { useEffect, useRef, useState } from "react";
import { registry } from "~telos/browser";
import {
	ago,
	Button,
	Field,
	Pill,
	Show,
	useInlineAction,
	useLoad,
	useToast,
} from "../ui.tsx";
import { REGIONS, regionName } from "./accountRegions.ts";
import { Dialog } from "../Dialog.tsx";
import type { Connection } from "./connections.ts";
import { ProviderIcon } from "./ProviderIcon.tsx";

export function awsStatus(status: Connection["status"]): {
	readonly tone: "ok" | "warn" | "bad";
	readonly label: string;
} {
	return status === "verified"
		? { tone: "ok", label: "Verified" }
		: status === "failed"
			? { tone: "bad", label: "Needs attention" }
			: { tone: "warn", label: "Setup pending" };
}

/** Start connecting another AWS account: a name, a region for its stack, and the one-click link. */
export function AddAwsConnection({
	names,
	onCreated,
	onBack,
	onClose,
}: {
	readonly names: readonly string[];
	readonly onCreated: (id: string, url?: string) => void;
	readonly onBack: () => void;
	readonly onClose: () => void;
}) {
	const [name, setName] = useState("");
	const nameInput = useRef<HTMLInputElement>(null);
	useEffect(() => {
		nameInput.current?.focus();
	}, []);
	const [region, setRegion] = useState("us-east-1");
	const [enableWorkspaceHost, setEnableWorkspaceHost] = useState(true);
	const { busy, run, errorView } = useInlineAction();
	const duplicate = names.includes(name);
	return (
		<Dialog
			title="Connect AWS account"
			subtitle="Add an account where your environments can run."
			busy={busy}
			dirty={Boolean(name || region !== "us-east-1")}
			back={onBack && { label: "All connections", onSelect: onBack }}
			onClose={onClose}
		>
			{(requestClose) => (
				<div className="integration-modal-body">
					<aside className="integration-guidance">
						<strong>Connect through an IAM role</strong>
						<p>
							You’ll create a CloudFormation stack in your AWS account. It grants
							this workspace an assumable role scoped by a unique ExternalId.
						</p>
						<span>
							No long-lived access keys to copy. Enable Workspace Host to also
							run CodeBuild deploys (and optional BYO S3/KMS state) in this
							account.
						</span>
					</aside>
					<form
						className="integration-form account-create-form"
						onSubmit={(event) => {
							event.preventDefault();
							if (duplicate) return;
							void run(async () => {
								try {
									const result = await registry.connectAws({
										name,
										region,
										origin: location.origin,
										enableWorkspaceHost,
									});
									onCreated(result.connection.id, result.quickCreateUrl);
								} catch (failure) {
									// The connection may have been saved before publishing its setup link failed.
									const saved = await registry
										.listWorkspaceConnections()
										.catch(() => null);
									const found = saved?.connections.find(
										(c) => c.id === `aws:${name}`,
									);
									if (found) onCreated(found.id);
									else throw failure;
								}
							});
						}}
					>
						<fieldset disabled={busy}>
							<Field
								label="Connection name"
								help="A stable name your environments can select, such as production."
							>
								<input
									ref={nameInput}
									className="input"
									required
									pattern="[a-z][a-z0-9\-]*"
									placeholder="production"
									value={name}
									onChange={(event) => setName(event.target.value)}
								/>
							</Field>
							<Field
								label="Setup region"
								help="Where the connection’s CloudFormation stack is created. Environments can use other regions."
							>
								<select
									className="input"
									value={region}
									onChange={(event) => setRegion(event.target.value)}
								>
									{REGIONS.map(([id, label]) => (
										<option key={id} value={id}>
											{label} · {id}
										</option>
									))}
								</select>
							</Field>
							<label
								style={{
									display: "flex",
									alignItems: "center",
									gap: "0.5rem",
									marginTop: "0.5rem",
									fontSize: "0.9rem",
								}}
							>
								<input
									type="checkbox"
									checked={enableWorkspaceHost}
									onChange={(event) =>
										setEnableWorkspaceHost(event.target.checked)
									}
								/>
								<span>
									Use as Workspace Host (CodeBuild runners &amp; optional BYO
									S3/KMS state)
								</span>
							</label>
						</fieldset>
						{duplicate && (
							<p className="notice error" role="alert">
								An AWS connection with this name already exists. Choose another
								name or manage the existing connection.
							</p>
						)}
						{errorView}
						<div className="integration-footer">
							<Button disabled={busy} onClick={requestClose}>
								Cancel
							</Button>
							<Button
								tone="primary"
								type="submit"
								disabled={busy || duplicate || !name}
							>
								{busy ? "Preparing setup…" : "Continue to AWS setup"}
							</Button>
						</div>
					</form>
				</div>
			)}
		</Dialog>
	);
}

/** Finish setting up an AWS provider, or manage a verified one: details, teardown, disconnect. */
export function ManageAwsConnection({
	connection,
	freshUrl,
	onChange,
	onDone,
	onClose,
}: {
	readonly connection: Connection;
	readonly freshUrl?: string | undefined;
	readonly onChange: () => void;
	readonly onDone: () => void;
	readonly onClose: () => void;
}) {
	const { busy, run, setError, errorView } = useInlineAction();
	const [disconnecting, setDisconnecting] = useState(false);
	const [deleteRole, setDeleteRole] = useState(false);
	const toast = useToast();
	const verified = connection.status === "verified";
	const name = connection.name ?? "";
	const aws = connection.aws;
	const status = awsStatus(connection.status);
	return (
		<Dialog
			title={`${verified ? "Manage" : "Finish connecting"} ${name}`}
			subtitle="AWS account · Workspace connection"
			busy={busy}
			dirty={false}
			onClose={onClose}
		>
			{(requestClose) => (
				<div className="integration-modal-body">
					<div className="integration-summary">
						<ProviderIcon kind="aws" />
						<div>
							<strong>{connection.label ?? name}</strong>
							<span>
								{aws?.accountId ?? "Account ID pending"} · {aws?.region}
							</span>
						</div>
						<Pill tone={status.tone}>{status.label}</Pill>
					</div>
					{verified ? (
						<>
							<div className="integration-guidance">
								<strong>Ready for deploys</strong>
								<p>
									Pick <strong>{connection.id}</strong> as the AWS connection in
									an environment’s settings to run it here.
								</p>
								{connection.verifiedAt && (
									<span className="muted">
										Verified {ago(connection.verifiedAt)}
									</span>
								)}
							</div>
							<details className="integration-details">
								<summary>Account details</summary>
								<dl>
									<dt>AWS account ID</dt>
									<dd>{aws?.accountId}</dd>
									<dt>Setup region</dt>
									<dd>
										{aws ? `${regionName(aws.region)} · ${aws.region}` : ""}
									</dd>
									<dt>Role</dt>
									<dd>
										<code>{aws?.roleArn ?? aws?.roleName}</code>
									</dd>
									<dt>CloudFormation stack</dt>
									<dd>
										{aws && (
											<a
												href={`https://${aws.region}.console.aws.amazon.com/cloudformation/home?region=${aws.region}#/stacks?filteringText=telos-link-${name}`}
												target="_blank"
												rel="noreferrer"
											>
												telos-link-{name} ↗
											</a>
										)}
									</dd>
								</dl>
							</details>
						</>
					) : (
						<PendingAwsSetup
							showLastError={!errorView}
							connection={connection}
							freshUrl={freshUrl}
							busy={busy}
							onVerify={(accountId) =>
								void run(async () => {
									try {
										await registry.verifyAws({ id: connection.id, accountId });
										toast(`${name} verified`);
									} finally {
										onChange();
									}
								})
							}
						/>
					)}
					{!disconnecting && errorView}
					<div className="integration-footer">
						<Button disabled={busy} onClick={requestClose}>
							{verified ? "Done" : "Finish later"}
						</Button>
					</div>
					<div className="integration-danger">
						<h3>Disconnect account</h3>
						<p>
							Environments using this connection will lose workspace access for
							future deploys. Existing resources stay in the AWS account.
						</p>
						{disconnecting ? (
							<div className="integration-disconnect-confirm">
								<strong>Disconnect {name}?</strong>
								<p>
									The connection will be removed from this workspace. Its AWS
									role and stack stay in place unless you choose to delete them.
								</p>
								{verified && (
									<label className="integration-checkbox">
										<input
											type="checkbox"
											checked={deleteRole}
											disabled={busy}
											onChange={(event) => setDeleteRole(event.target.checked)}
										/>
										Also delete the connection’s IAM role and CloudFormation
										stack
									</label>
								)}
								{errorView}
								<div className="integration-footer">
									<Button
										disabled={busy}
										onClick={() => {
											setDisconnecting(false);
											setDeleteRole(false);
											setError(null);
										}}
									>
										Keep connection
									</Button>
									<Button
										tone="danger"
										disabled={busy}
										onClick={() =>
											void run(async () => {
												if (deleteRole && verified) {
													for (let attempt = 0; attempt < 6; attempt++) {
														const result = await registry.teardownAws({
															id: connection.id,
														});
														if (result.outcome !== "deleting") {
															toast(
																`${name} disconnected and its role deleted`,
															);
															onDone();
															return;
														}
														if (attempt < 5)
															await new Promise((resolve) =>
																setTimeout(resolve, 8000),
															);
													}
													throw new Error(
														`The stack telos-link-${name} is still deleting. Try again in a minute to finish disconnecting.`,
													);
												}
												await registry.disconnect({ id: connection.id });
												toast(
													`${name} disconnected. Its role and stack remain in AWS.`,
												);
												onDone();
											})
										}
									>
										{busy
											? "Disconnecting…"
											: deleteRole
												? "Disconnect and delete role"
												: "Confirm disconnect"}
									</Button>
								</div>
							</div>
						) : (
							<Button
								tone="danger"
								disabled={busy}
								onClick={() => {
									setDisconnecting(true);
									setError(null);
								}}
							>
								Disconnect
							</Button>
						)}
					</div>
				</div>
			)}
		</Dialog>
	);
}

function PendingAwsSetup({
	connection,
	showLastError,
	freshUrl,
	busy,
	onVerify,
}: {
	readonly connection: Connection;
	readonly showLastError: boolean;
	readonly freshUrl?: string | undefined;
	readonly busy: boolean;
	readonly onVerify: (id: string) => void;
}) {
	const [link, reloadLink] = useLoad(
		() =>
			freshUrl
				? Promise.resolve({ quickCreateUrl: freshUrl })
				: registry.awsLink({ id: connection.id, origin: location.origin }),
		[connection.id, freshUrl],
	);
	const [manual, setManual] = useState(Boolean(connection.lastError));
	const [accountId, setAccountId] = useState(connection.aws?.accountId ?? "");
	return (
		<div className="account-setup">
			<section>
				<h3>
					<span className="account-step">1</span>Create the role in AWS
				</h3>
				<p>
					Open CloudFormation while signed in to the account you’re connecting.
					Create the pre-filled stack and allow it to create the IAM role.
				</p>
				<Show of={link} skeleton={1} retry={<Button size="sm" onClick={reloadLink}>Retry setup link</Button>}>
					{({ quickCreateUrl }) => (
						<a
							className="btn primary"
							href={quickCreateUrl}
							target="_blank"
							rel="noreferrer"
						>
							Open CloudFormation ↗
						</a>
					)}
				</Show>
				<p className="small muted">
					Stack region:{" "}
					{connection.aws ? regionName(connection.aws.region) : ""}. The link
					expires after 12 hours; reopen this provider for a fresh link.
				</p>
			</section>
			<section>
				<h3>
					<span className="account-step">2</span>Verify the connection
				</h3>
				<p>
					The stack reports back when it’s ready. You can close this and resume
					setup from Connections.
				</p>
				<div className="account-waiting" role="status">
					<span className="dot warn" />
					Waiting for verification…
				</div>
				{showLastError && connection.lastError && (
					<p className="notice error" role="alert">
						{connection.lastError}
					</p>
				)}
				{manual || connection.lastError ? (
					<form
						className="integration-form"
						onSubmit={(event) => {
							event.preventDefault();
							onVerify(accountId);
						}}
					>
						<Field
							label="AWS account ID"
							help="If automatic verification hasn’t completed, enter the 12-digit ID of the account where you created the stack."
						>
							<input
								className="input"
								value={accountId}
								disabled={busy}
								onChange={(event) =>
									setAccountId(
										event.target.value.replace(/\D/gu, "").slice(0, 12),
									)
								}
								inputMode="numeric"
								pattern="[0-9]{12}"
								placeholder="123456789012"
								required
							/>
						</Field>
						<div>
							<Button
								tone="primary"
								type="submit"
								disabled={busy || accountId.length !== 12}
							>
								{busy ? "Verifying…" : "Verify account"}
							</Button>
						</div>
					</form>
				) : (
					<Button size="sm" tone="ghost" onClick={() => setManual(true)}>
						Enter account ID manually
					</Button>
				)}
			</section>
		</div>
	);
}
