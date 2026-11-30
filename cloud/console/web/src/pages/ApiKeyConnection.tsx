import { useEffect, useRef, useState } from "react";
import { registry } from "~telos/browser";
import {
	Button,
	Field,
	Pill,
	Show,
	useInlineAction,
	useLoad,
	useToast,
} from "../ui.tsx";
import { connectionSecret } from "../words.ts";
import { Dialog } from "../Dialog.tsx";
import {
	type Connection,
	displayName,
	type ProviderChoice,
} from "./connections.ts";
import { ProviderIcon } from "./ProviderIcon.tsx";

/** Connect a provider that takes an API key, or manage one that is connected: label, credential, zones, disconnect. */
export function ApiKeyConnection({
	provider,
	connection,
	connections,
	onBack,
	onClose,
	onDone,
}: {
	readonly provider: ProviderChoice;
	readonly connection: Connection | undefined;
	readonly connections: readonly Connection[];
	readonly onBack?: (() => void) | undefined;
	readonly onClose: () => void;
	readonly onDone: () => void;
}) {
	const form = useRef<HTMLFormElement>(null);
	useEffect(() => {
		form.current?.querySelector("input")?.focus();
	}, []);
	const [label, setLabel] = useState(connection?.label ?? "");
	const [name, setName] = useState("");
	const [value, setValue] = useState("");
	const [replace, setReplace] = useState(false);
	const [additional, setAdditional] = useState(false);
	const [disconnecting, setDisconnecting] = useState(false);
	const { busy, run, setError, errorView } = useInlineAction();
	const toast = useToast();
	const defaultTaken = connections.some(
		(c) => c.provider === provider.id && !c.name,
	);
	const needsName = !connection && (defaultTaken || additional);
	const id =
		connection?.id ??
		(needsName && name ? `${provider.id}:${name}` : provider.id);
	const duplicate =
		!connection &&
		(!needsName || Boolean(name)) &&
		connections.some((c) => c.id === id);
	const dirty = Boolean(value || name || label !== (connection?.label ?? ""));
	const requiresValue = !connection || replace;
	const changed = label.trim() !== (connection?.label ?? "") || replace;
	const finish = (action: () => Promise<unknown>, message: string) =>
		run(async () => {
			await action();
			toast(message);
			onDone();
		});
	const title = connection
		? `Manage ${displayName(connection)}`
		: `Connect ${provider.label}`;
	return (
		<Dialog
			title={title}
			subtitle={
				connection
					? "Manage this workspace connection."
					: "Available to every project in this workspace."
			}
			back={onBack && { label: "All connections", onSelect: onBack }}
			busy={busy}
			dirty={dirty}
			onClose={onClose}
		>
			{(requestClose) => (
				<div className="integration-modal-body">
					<form
						ref={form}
						className="integration-form"
						onSubmit={(event) => {
							event.preventDefault();
							if (duplicate || busy) return;
							if (connection && !replace)
								void finish(
									() =>
										registry.labelConnection({
											id: connection.id,
											label,
										}),
									"Connection updated",
								);
							else
								void finish(
									() =>
										registry.connect({
											provider: provider.id,
											value,
											label,
											...(connection?.name
												? { name: connection.name }
												: needsName
													? { name }
													: {}),
											...(connection ? { replace: true } : {}),
										}),
									connection ? "Connection updated" : "Connection added",
								);
						}}
					>
						<fieldset disabled={busy}>
							{connection && (
								<div className="integration-summary">
									<ProviderIcon kind={provider.id} />
									<div>
										<strong>{provider.label}</strong>
										<span>
											{connection.name
												? `Named ${connection.name}`
												: "Default connection"}
										</span>
									</div>
									<Pill tone="ok">Connected</Pill>
								</div>
							)}
							<Field
								label="Label"
								help="Optional. A friendly name to help your team recognize this connection."
							>
								<input
									className="input"
									placeholder="Production account"
									value={label}
									onChange={(event) => setLabel(event.target.value)}
								/>
							</Field>
							{!connection && !defaultTaken && (
								<label className="integration-checkbox">
									<input
										type="checkbox"
										checked={additional}
										onChange={(event) => setAdditional(event.target.checked)}
									/>
									Give it a name of its own
								</label>
							)}
							{needsName && (
								<Field
									label="Name"
									help={
										defaultTaken
											? `The default ${provider.label} connection exists. Name this one so environments can pick it, as ${provider.id}:<name>.`
											: "A stable name environments can select. Leave this off to be the default connection."
									}
								>
									<input
										className="input"
										required
										pattern="[a-z][a-z0-9\-]*"
										placeholder="work"
										value={name}
										onChange={(event) => setName(event.target.value)}
									/>
								</Field>
							)}
							{connection && (
								<div className="integration-credential">
									<div>
										<strong>Credential</strong>
										<p>
											A value is stored securely. It is never displayed here.
										</p>
									</div>
									<Button
										onClick={() => {
											setReplace(!replace);
											setValue("");
											setError(null);
										}}
									>
										{replace ? "Keep existing" : "Replace credential"}
									</Button>
								</div>
							)}
							{requiresValue && (
								<>
									<aside className="integration-guidance">
										<strong>Get your {provider.label} credential</strong>
										<p>{provider.obtain}</p>
										{provider.docs && (
											<a href={provider.docs} target="_blank" rel="noreferrer">
												Open {provider.label} settings ↗
											</a>
										)}
									</aside>
									<Field
										label={connection ? "New credential" : "Credential"}
										help="Verified with the provider before it is saved."
									>
										<input
											className="input"
											type="password"
											autoComplete="new-password"
											required
											value={value}
											onChange={(event) => setValue(event.target.value)}
										/>
									</Field>
								</>
							)}
						</fieldset>
						{duplicate && (
							<p className="notice error" role="alert">
								A connection with this name already exists. Manage the existing
								connection or choose a different name.
							</p>
						)}
						{!disconnecting && errorView}
						<div className="integration-footer">
							<Button disabled={busy} onClick={requestClose}>
								Cancel
							</Button>
							<Button
								tone="primary"
								type="submit"
								disabled={
									busy ||
									duplicate ||
									(requiresValue && !value.trim()) ||
									(connection ? !changed : Boolean(needsName && !name))
								}
							>
								{busy
									? requiresValue
										? "Verifying…"
										: "Saving…"
									: connection
										? replace
											? "Verify and save"
											: "Save changes"
										: "Verify and connect"}
							</Button>
						</div>
					</form>
					{connection && (
						<>
							{provider.id === "cloudflare" && (
								<details className="integration-details">
									<summary>Available DNS zones</summary>
									<ConnectionZones connection={connection} />
								</details>
							)}
							<details className="integration-details">
								<summary>Connection details</summary>
								<dl>
									<dt>Id</dt>
									<dd>
										<code>{connection.id}</code>
									</dd>
									<dt>Read by providers as</dt>
									<dd>
										<code>{connectionSecret(connection.id)}</code>
									</dd>
									<dt>Scope</dt>
									<dd>
										All workspace projects, unless an environment has its own.
									</dd>
								</dl>
							</details>
							<div className="integration-danger">
								<h3>Disconnect</h3>
								<p>
									Removes this credential. Future deploys that depend on it will
									fail until another is connected. The provider account and its
									resources remain in place.
								</p>
								{disconnecting ? (
									<div className="integration-disconnect-confirm">
										<strong>Disconnect {displayName(connection)}?</strong>
										{errorView}
										<div className="integration-footer">
											<Button
												disabled={busy}
												onClick={() => {
													setDisconnecting(false);
													setError(null);
												}}
											>
												Keep connection
											</Button>
											<Button
												tone="danger"
												disabled={busy}
												onClick={() =>
													void finish(
														() =>
															registry.disconnect({
																id: connection.id,
															}),
														"Connection removed",
													)
												}
											>
												{busy ? "Disconnecting…" : "Confirm disconnect"}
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
						</>
					)}
				</div>
			)}
		</Dialog>
	);
}

function ConnectionZones({
	connection,
}: {
	readonly connection: Connection;
}) {
	const [result] = useLoad(
		() => registry.cloudflareZones({ id: connection.id }),
		[connection.id],
	);
	return (
		<Show of={result} skeleton={1}>
			{({ zones }) =>
				zones.length ? (
					<ul className="integration-zones">
						{zones.map((zone) => (
							<li key={zone.id}>
								<span>
									{zone.name} <code className="muted">{zone.id}</code>
								</span>
								<Pill tone={zone.status === "active" ? "ok" : "warn"}>
									{zone.status}
								</Pill>
							</li>
						))}
					</ul>
				) : (
					<p className="muted small">This token has no visible DNS zones.</p>
				)
			}
		</Show>
	);
}
