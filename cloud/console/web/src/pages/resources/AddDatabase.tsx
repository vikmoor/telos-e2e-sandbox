import { useEffect, useId, useRef, useState } from "react";
import { type PlaceableOn, placeableOn } from "telos/platform/providers";
import { registry } from "~telos/browser";
import { href } from "../../router.ts";
import { codeOf, messageOf } from "../../session.ts";
import { Button, Field, useInlineAction } from "../../ui.tsx";
import { implementation, runsOn } from "../../words.ts";
import { NEON_REGIONS, REGIONS } from "../accountRegions.ts";
import { Dialog } from "../../Dialog.tsx";
import { type Connections, usable } from "../connections.ts";
import { defaultName } from "./defaultName.ts";

/** Where a new database can run: every provider the table lets run one by name. `external` is one the person already runs; Telos only records how to reach it. */
type Place = PlaceableOn<"database">;
type Hosted = Exclude<Place, "external">;
/** In the order offered; every place the table allows needs its words. */
const PLACE_WORD: Record<Place, string> = {
	neon: "Neon · Neon Postgres",
	aws: "AWS · Amazon RDS Postgres",
	external: "An external database (one you already run)",
};
const PLACES = (Object.keys(PLACE_WORD) as Place[]).filter((place) =>
	placeableOn("database").includes(place),
);
const DEFAULT_REGION: Record<Hosted, string> = {
	neon: "aws-us-east-1",
	aws: "us-east-2",
};
const regionsOf = (place: Hosted) =>
	place === "neon" ? NEON_REGIONS : REGIONS;

const usableFor = (connections: Connections, provider: string) =>
	connections.filter(
		(c) =>
			c.provider === provider &&
			usable(c),
	);

type ConnectionsState = "loading" | "error" | "ready";

/** What a database may be called: what the server accepts (`resourceNameProblem`). */
const NAME = /^[A-Za-z][A-Za-z0-9]{0,39}$/u;

/** What a database is created with: the request, whole, so it can be made again the same way (Redo). */
export type CreateRequest = Parameters<typeof registry.createInstance>[0];

/** What the Add form reports once a database is asked for. */
export type Created = {
	/** Whether work was queued. */
	readonly queued: boolean;
	readonly name: string;
	readonly request: CreateRequest;
	/** The job queued, if any: its id, and whether it can still be cancelled. */
	readonly job: { readonly id: string; readonly endable?: string | undefined } | null;
	/** What happened, in a sentence for a toast. */
	readonly said: string;
};


/**
 * Add a database Telos creates (on Neon or AWS) or one the person already
 * runs, or replace the connection URL of one they already run. What is typed
 * for one place is kept while another is chosen.
 */
export function AddDatabase({
	project,
	environment,
	name: initialName,
	change,
	taken,
	suggestions = [],
	connections,
	connectionsState,
	onClose,
	onCreated,
	before,
}: {
	readonly project: string;
	readonly environment: string;
	/** Asked before saving: false when what is being changed has gone meanwhile (handled by whoever asked). */
	readonly before?: (() => Promise<boolean>) | undefined;
	readonly name: string;
	/** The named resource is a database the person already runs; only its connection URL is replaced. */
	readonly change: boolean;
	readonly taken: readonly string[];
	/** Names the application declares that no database here answers: offered to fill in with a click. */
	readonly suggestions?: readonly string[];
	readonly connections: Connections;
	readonly connectionsState: ConnectionsState;
	readonly onClose: () => void;
	/** Once asked for: what was asked for and queued. The caller says so (a toast with Undo). */
	readonly onCreated: (created: Created) => void;
}) {
	// The common case is two keystrokes: a name is offered, selected so typing replaces it, and
	// everything else has a default, folded under Options.
	const [name, setName] = useState(() =>
		change || initialName ? initialName : defaultName(suggestions, taken),
	);
	const nameField = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (change) return;
		// After the dialog has put focus on the field: select the offered name.
		const frame = requestAnimationFrame(() => {
			nameField.current?.focus();
			nameField.current?.select();
		});
		return () => cancelAnimationFrame(frame);
	}, [change]);
	const [showOptions, setShowOptions] = useState(false);
	const optionsId = useId();
	const [url, setUrl] = useState("");
	const [place, setPlace] = useState<Place>(change ? "external" : "neon");
	const [connection, setConnection] = useState("");
	const [region, setRegion] = useState(DEFAULT_REGION.neon);
	const [touched, setTouched] = useState(change);
	// The server tests the connection first. Only after it could not connect is skipping the test offered.
	const [unreachable, setUnreachable] = useState(false);
	const [untested, setUntested] = useState(false);
	const { busy, run, errorView } = useInlineAction(messageOf);
	const accounts = usableFor(connections, place);
	const hasNeon = usableFor(connections, "neon").length > 0;
	// Until the person chooses, start where an account is already connected.
	useEffect(() => {
		if (touched || connectionsState !== "ready" || hasNeon) return;
		setPlace("aws");
		setRegion(DEFAULT_REGION.aws);
	}, [touched, connectionsState, hasNeon]);
	// AWS can use the workspace's own account; anything else needs a connected one.
	const account =
		accounts.find((c) => c.id === connection)?.id ??
		(place === "aws" ? "" : (accounts[0]?.id ?? ""));
	const external = place === "external";
	const skipTest = unreachable && untested;
	const needsAccount = !external && place !== "aws" && accounts.length === 0;
	const duplicate = !change && taken.includes(name);
	// Said as it is typed, in the same words and place for either problem; nothing to say before typing.
	const problem = change
		? null
		: duplicate
			? `${environment} already has a database named ${name}.`
			: name && !NAME.test(name)
				? name.length > 40
					? "At most 40 letters and digits."
					: /^[^A-Za-z]/u.test(name)
						? "Start with a letter."
						: "Letters and digits only: no spaces or symbols."
				: null;
	const offered = suggestions.filter((n) => !taken.includes(n));
	const placeholder =
		["Orders", "Reports", "Billing", "Events", "Main"].find((n) => !taken.includes(n)) ?? "Orders";
	const choosePlace = (next: Place) => {
		setTouched(true);
		setPlace(next);
		setConnection("");
		if (next !== "external") setRegion(DEFAULT_REGION[next]);
	};
	const create = () =>
		run(async () => {
			if (before && !(await before())) return;
			const request: CreateRequest = {
				project,
				environment,
				kind: "database",
				name,
				provider: place,
				...(external
					? { url: url.trim(), ...(skipTest ? { check: false } : {}) }
					: { region, ...(account ? { connection: account } : {}) }),
			};
			const { job } = await registry
				.createInstance(request)
				.catch((failure: unknown) => {
					if (codeOf(failure) === "unreachable") setUnreachable(true);
					throw failure;
				});
			onCreated({
				queued: job !== null,
				name,
				request,
				job: job ? { id: job.id, endable: job.endable } : null,
				said: external
					? change
						? `Changing ${name}'s connection URL. The deployed application uses it once deployed again.`
						: `Adding ${name}. It is ready in a moment.`
					: `Creating ${name}. This takes a minute or more.`,
			});
		});
	const blocked =
		busy || !name || problem !== null || needsAccount || (external && !url.trim());
	// What the defaults come to, in one line: "Neon Postgres · US East (Ohio) · connection Work".
	const chosen = external
		? "An external database you already run"
		: [
				implementation(place, "database"),
				regionsOf(place).find(([id]) => id === region)?.[1] ?? region,
				account
					? `connection ${accounts.find((c) => c.id === account)?.label ?? accounts.find((c) => c.id === account)?.name ?? account}`
					: place === "aws"
						? "workspace AWS account"
						: null,
			]
				.filter(Boolean)
				.join(" · ");
	// A choice is needed (no connection to create it with): the options are open, saying so.
	const optionsOpen = showOptions || needsAccount;
	return (
		<Dialog
			title={change ? `Change connection URL for ${name}` : "Add database"}
			subtitle={
				external
					? `An external database, for ${project} / ${environment}.`
					: `A new, empty database for ${project} / ${environment}.`
			}
			busy={busy}
			// Only what is more than a name is worth asking about before it is thrown away.
			dirty={
				url !== "" ||
				touched !== change ||
				connection !== "" ||
				(place !== "external" && region !== DEFAULT_REGION[place])
			}
			onClose={onClose}
		>
			{(requestClose) => (
				<div className="integration-modal-body">
					<form
						className="form"
						noValidate
						onSubmit={(event) => {
							event.preventDefault();
							if (!blocked) void create();
						}}
					>
						{!change && offered.length > 0 && (
							<div className="add-suggestions">
								<span className="small muted">Declared by the application, no database yet:</span>
								<span className="inline">
									{offered.map((suggestion) => (
										<button
											key={suggestion}
											type="button"
											className="chip"
											aria-pressed={name === suggestion}
											disabled={busy}
											onClick={() => setName(suggestion)}
										>
											{suggestion}
										</button>
									))}
								</span>
							</div>
						)}
						<Field
							label="Name"
							help={
								change ? undefined : problem ? (
									<span className="field-error" id="add-database-name-problem" role="alert">
										{problem}
									</span>
								) : (
									"Letters and digits, starting with a letter. Use the name your application declares."
								)
							}
						>
							<input
								ref={nameField}
								className="input"
								data-autofocus={change ? undefined : true}
								aria-invalid={problem ? true : undefined}
								aria-describedby={problem ? "add-database-name-problem" : undefined}
								autoComplete="off"
								spellCheck={false}
								value={name}
								readOnly={change}
								disabled={busy}
								onChange={(e) => setName(e.target.value.trim())}
								placeholder={`e.g. ${placeholder}`}
							/>
						</Field>
						{external && (
							<Field
								label="Connection URL"
								help="A Postgres URL, such as postgres://user:password@host:5432/database. Telos stores it sealed and never shows it again. Telos will not create, copy, or delete this database."
							>
								<input
									className="input mono"
									type="password"
									data-autofocus={change || undefined}
									required
									autoComplete="off"
									spellCheck={false}
									value={url}
									disabled={busy}
									onChange={(e) => setUrl(e.target.value)}
									placeholder="postgres://…"
								/>
							</Field>
						)}
						<div className="add-options" data-open={optionsOpen || undefined}>
							<button
								type="button"
								className="add-options-toggle"
								aria-expanded={optionsOpen}
								aria-controls={optionsId}
								disabled={needsAccount}
								onClick={() => setShowOptions(!showOptions)}
							>
								<span aria-hidden="true">{optionsOpen ? "▾" : "▸"}</span>
								<span>Options</span>
								{!optionsOpen && <span className="add-options-summary">{chosen}</span>}
							</button>
							{optionsOpen && (
								<div id={optionsId} className="add-options-fields">
									<Field label="Runs on">
										<select
											className="input"
											value={place}
											disabled={busy || change}
											aria-readonly={change || undefined}
											onChange={(e) => choosePlace(e.target.value as Place)}
										>
											{PLACES.map((option) => (
												<option key={option} value={option}>
													{PLACE_WORD[option]}
												</option>
											))}
										</select>
									</Field>
									{!external && (
										<HostedFields
											place={place}
											accounts={accounts}
											account={account}
											needsAccount={needsAccount}
											connectionsState={connectionsState}
											region={region}
											busy={busy}
											onAccount={setConnection}
											onRegion={setRegion}
										/>
									)}
								</div>
							)}
						</div>
						<p className="small muted">
							{change
								? "The deployed application keeps using the old URL until it is deployed again."
								: external
									? "Nothing is created. Telos tests the connection, then records it; it is ready in a moment. You can change its URL later."
									: "Creating a database takes a minute or more. You can leave this page while it finishes. Its connection and region cannot be changed later."}
						</p>
						{errorView}
						{external && unreachable && (
							<div>
								<label className="inline">
									<input
										type="checkbox"
										checked={untested}
										disabled={busy}
										onChange={(e) => setUntested(e.target.checked)}
									/>
									{change
										? "Change it without testing the connection"
										: "Add it without testing the connection"}
								</label>
								<span className="resource-caption">
									Use this when only your application can reach the database,
									for example inside a private network.
								</span>
							</div>
						)}
						<div className="integration-footer">
							<Button disabled={busy} onClick={requestClose}>
								Cancel
							</Button>
							<Button
								tone="primary"
								type="submit"
								disabled={blocked}
							>
								{external
									? busy
										? skipTest
											? "Saving…"
											: "Testing connection…"
										: change
											? "Change URL"
											: "Add database"
									: busy
										? "Starting…"
										: "Create database"}
							</Button>
						</div>
					</form>
				</div>
			)}
		</Dialog>
	);
}

/** A database Telos creates: the connection it is created through, and its region. */
function HostedFields({
	place,
	accounts,
	account,
	needsAccount,
	connectionsState,
	region,
	busy,
	onAccount,
	onRegion,
}: {
	readonly place: Hosted;
	/** The connected accounts of `place` that can be used. */
	readonly accounts: Connections;
	/** The chosen account's id; empty for the workspace's own AWS account. */
	readonly account: string;
	/** `place` needs a connected account and has none, so there is nothing to choose. */
	readonly needsAccount: boolean;
	readonly connectionsState: ConnectionsState;
	readonly region: string;
	readonly busy: boolean;
	readonly onAccount: (id: string) => void;
	readonly onRegion: (region: string) => void;
}) {
	return (
		<>
			{needsAccount ? (
				<p className="notice">
					{connectionsState === "loading"
						? "Loading connections…"
						: connectionsState === "error"
							? "Connections could not be loaded. Close this and try again."
							: `No ${runsOn(place)} connection is in this workspace yet. `}
					{connectionsState === "ready" && (
						<a href={href.connections()}>
							Add a {runsOn(place)} connection →
						</a>
					)}
				</p>
			) : (
				<Field label="Connection">
					<select
						className="input"
						value={account}
						disabled={busy}
						onChange={(e) => onAccount(e.target.value)}
					>
						{place === "aws" && (
							<option value="">Workspace AWS</option>
						)}
						{accounts.map((c) => (
							<option key={c.id} value={c.id}>
								{c.label ?? c.name ?? c.id}
							</option>
						))}
					</select>
				</Field>
			)}
			<Field label="Region">
				<select
					className="input"
					value={region}
					disabled={busy}
					onChange={(e) => onRegion(e.target.value)}
				>
					{regionsOf(place).map(([id, label]) => (
						<option key={id} value={id}>
							{label} · {id}
						</option>
					))}
				</select>
			</Field>
		</>
	);
}
