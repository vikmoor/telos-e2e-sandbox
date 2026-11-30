import { type CSSProperties, useState } from "react";
import { registry } from "~telos/browser";
import {
	Button,
	Card,
	Confirm,
	Empty,
	Field,
	Pill,
	Show,
	useAction,
	useLoad,
} from "../ui.tsx";

/** Requirements come from the exact source catalog, not uncommitted source. A preview reads through to its base environment. */
export function useSecretReadiness(
	project: string,
	environment: string,
	base?: string,
) {
	return useLoad(async () => {
		const [listed, inherited, declared, shared, projectWide] = await Promise.all([
			registry.listSecrets({ project, environment }),
			base
				? registry.listSecrets({ project, environment: base })
				: Promise.resolve({ secrets: [] }),
			registry.listDeclared({ project, environment }),
				registry.listSharedSecrets(),
				registry.listProjectSecrets({ project }),
			]);
		const catalog = declared.declared
			? (
					await registry.getCatalog({
						project,
						fingerprint: declared.declared.fingerprint,
					})
				).catalog
			: null;
		// The order a value is looked up in: the environment, a preview's base, the project, the workspace.
		const from: Record<string, string> = {};
		for (const [source, found] of [
			["the workspace", shared.secrets],
			["the project", projectWide.secrets],
			[base ?? "", inherited.secrets],
			[environment, listed.secrets],
		] as const)
			for (const secret of found) from[secret.name] = source;
		const set = new Set(Object.keys(from));
		const required = catalog?.secrets ?? [];
		return {
			set: [...set],
			own: listed.secrets.map((s) => s.name),
			/** Where each set secret's value comes from: an environment's name, "the project", or "the workspace". */
			from,
			required,
			missing: required.filter((name) => !set.has(name)),
			fingerprint: declared.declared?.fingerprint ?? null,
		};
	}, [project, environment, base]);
}

/**
 * The form that sets one secret: a new one when `editing` is empty, else a
 * new value for the one named. The caller keys it by `editing`.
 */
function SecretForm({
	editing,
	busy,
	style,
	onSave,
	onCancel,
}: {
	readonly editing: string;
	readonly busy: boolean;
	readonly style?: CSSProperties;
	readonly onSave: (name: string, value: string) => void;
	readonly onCancel: () => void;
}) {
	return (
		<form
			className="form"
			style={style}
			onSubmit={(event) => {
				event.preventDefault();
				const data = new FormData(event.currentTarget);
				onSave(String(data.get("name")), String(data.get("value")));
			}}
		>
			<div className="row">
				<Field label="Name">
					<input
						className="input"
						name="name"
						defaultValue={editing}
						readOnly={!!editing}
						required
						autoFocus={!editing}
					/>
				</Field>
				<Field label="Value">
					<input
						className="input"
						name="value"
						type="password"
						required
						autoComplete="new-password"
						autoFocus={!!editing}
					/>
				</Field>
			</div>
			<span className="inline">
				<Button type="submit" tone="primary" disabled={busy}>
					Save secret
				</Button>
				<Button onClick={onCancel} disabled={busy}>
					Cancel
				</Button>
			</span>
		</form>
	);
}

/** An environment's (or preview's) own secrets: what the code declares, what is set, and controls to change them. */
export function Secrets({
	project,
	environment,
	base,
	note,
}: {
	readonly project: string;
	readonly environment: string;
	readonly note?: string;
	readonly base?: string;
}) {
	const [secrets, reload] = useSecretReadiness(project, environment, base);
	const [editing, setEditing] = useState<string | null>(null);
	const { run, busy } = useAction(() => {
		setEditing(null);
		reload();
	});
	const onSet = (name: string, value: string) =>
		void run(
			() => registry.setSecret({ project, environment, name, value }),
			"Secret saved",
		);
	return (
		<>
			<div className="resource-section-heading">
				<h2>Secrets</h2>
				<Button size="sm" onClick={() => setEditing("")}>
					Add secret
				</Button>
			</div>
			{note && <p className="small muted">{note}</p>}
			<Show of={secrets} retry={<Button onClick={reload}>Retry secrets</Button>}>
				{(data) => {
					const names = [...new Set([...data.required, ...data.set])];
					return (
						<>
							<Card flush>
								{names.length ? (
									<table className="secret-table">
										<thead>
											<tr>
												<th>Name</th>
												<th>Status</th>
												<th />
											</tr>
										</thead>
										<tbody>
											{names.map((name) => (
												<tr key={name}>
													<td>
														<code>{name}</code>
														{!data.required.includes(name) && (
															<span className="resource-caption">
																Not in recorded declarations
															</span>
														)}
													</td>
													<td>
														<Pill
															tone={
																data.set.includes(name) ? undefined : "warn"
															}
														>
															{data.own.includes(name)
																? "Set"
																: data.set.includes(name)
																	? "Inherited"
																				: "Missing"}
																	</Pill>
																	{data.set.includes(name) && !data.own.includes(name) && (
																		<span className="resource-caption">
																			From {data.from[name]}
																		</span>
																	)}
													</td>
													<td className="actions">
														<span className="inline">
															<Button
																size="sm"
																onClick={() => setEditing(name)}
															>
																{data.own.includes(name) ? "Replace" : "Set"}
															</Button>
															{data.own.includes(name) && !busy && (
																<Confirm
																	label="Remove"
																	onConfirm={() =>
																		void run(
																			() =>
																				registry.unsetSecret({
																					project,
																					environment,
																					name,
																				}),
																			"Secret removed",
																		)
																	}
																/>
															)}
														</span>
													</td>
												</tr>
											))}
										</tbody>
									</table>
								) : (
									<Empty>No secrets set or recorded.</Empty>
								)}
							</Card>
							<p className="small muted secret-source">
								{data.fingerprint ? (
									<>
										Requirements from recorded catalog{" "}
										<code>{data.fingerprint.slice(0, 8)}</code>.
									</>
								) : (
									"Read requirements from Overview to identify required secrets."
								)}{" "}
								Values are never displayed.
							</p>
						</>
					);
				}}
			</Show>
			{editing !== null && (
				<Card title={editing ? editing : "Add secret"}>
					<SecretForm
						key={editing}
						editing={editing}
						busy={busy}
						onSave={onSet}
						onCancel={() => setEditing(null)}
					/>
				</Card>
			)}
		</>
	);
}

/**
 * Secrets set once for a project. Every environment of the project reads
 * one when it has no value of its own; values are never shown.
 */
export function ProjectSecrets({ project }: { readonly project: string }) {
	const [secrets, reload] = useLoad(
		() => registry.listProjectSecrets({ project }),
		[project],
	);
	const [editing, setEditing] = useState<string | null>(null);
	const { run, busy } = useAction(() => {
		setEditing(null);
		reload();
	});
	const onSet = (name: string, value: string) =>
		void run(
			() => registry.setProjectSecret({ project, name, value }),
			"Secret saved",
		);
	return (
		<Card
			title="Project secrets"
			hint="Read by every environment that has no value of its own"
			actions={
				<Button size="sm" onClick={() => setEditing("")}>
					Add secret
				</Button>
			}
			flush
		>
			<Show of={secrets}>
				{({ secrets }) =>
					secrets.length ? (
						<table className="secret-table">
							<thead>
								<tr>
									<th>Name</th>
									<th />
								</tr>
							</thead>
							<tbody>
								{secrets.map(({ name }) => (
									<tr key={name}>
										<td>
											<code>{name}</code>
										</td>
										<td className="actions">
											<span className="inline">
												<Button size="sm" onClick={() => setEditing(name)}>
													Replace
												</Button>
												{!busy && (
													<Confirm
														label="Remove"
														onConfirm={() =>
															void run(
																() =>
																	registry.unsetProjectSecret({ project, name }),
																"Secret removed",
															)
														}
													/>
												)}
											</span>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					) : (
						<Empty>
							No project secrets. Add one to set a value once for every
							environment of {project}.
						</Empty>
					)
				}
			</Show>
			{secrets.state === "error" && (
				<div style={{ padding: "0 1.1rem 1rem" }}>
					<Button onClick={reload}>Retry secrets</Button>
				</div>
			)}
			{editing !== null && (
				<SecretForm
					key={editing}
					editing={editing}
					busy={busy}
					style={{ padding: "1rem 1.1rem" }}
					onSave={onSet}
					onCancel={() => setEditing(null)}
				/>
			)}
			<p className="small muted" style={{ padding: "0 1.1rem 1rem" }}>
				A value set on an environment is used before the project's. Values are
				never displayed.
			</p>
		</Card>
	);
}
