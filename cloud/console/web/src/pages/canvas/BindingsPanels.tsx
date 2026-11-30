import { type ReactNode, useState } from "react";
import { href } from "../../router.ts";
import { Button, Pill } from "../../ui.tsx";
import { BINDING_STATE, beingDeleted, phaseOf } from "../resources/status.ts";
import { bindRefusal, listWords, targetRefusal, targetWarning } from "./bindings.ts";
import type { DrawerContext } from "./CardDrawer.tsx";
import { databaseId, type Instances, nameId } from "./graph.ts";
import { DatabaseIcon, LinksIcon } from "./icons.tsx";
import { Menu, type MenuItem } from "./Menu.tsx";

/**
 * Which database answers each declared name, as a drawer changes it: a
 * runtime's names, each with a choice of database; a database's names, each
 * with Move…, and the other names it could answer; a dashed card's choice
 * of a database the environment has. Every change goes through the
 * canvas's one binding save (`onApply`).
 */

/** Why bindings cannot be changed here, if they cannot. */
export function bindingsLocked(context: DrawerContext): ReactNode {
	const { view, config, environment, project } = context;
	if (view.base !== null) return null;
	if (config.state === "error") return `Bindings cannot be changed right now: ${config.message}`;
	if (config.state === "ready" && !config.value.config?.environments[environment])
		return (
			<>
				Set up this environment under{" "}
				<a href={href.environment(project, environment, "settings")}>Environment settings</a>{" "}
				before changing its bindings.
			</>
		);
	return null;
}

/** A choice of database for one declared name, applied as it is chosen. Databases that would answer two names are offered but cannot be chosen, and say why. */
export function AnswerSelect({
	declared,
	context,
	label,
	placeholder,
	exclude,
}: {
	readonly declared: string;
	readonly context: DrawerContext;
	readonly label: string;
	/** Shown as the first, empty choice instead of the name's current database. */
	readonly placeholder?: string;
	/** A database not to offer: the one the drawer is about, when moving a name away from it. */
	readonly exclude?: string;
}) {
	const { view, answers } = context;
	const current = answers[declared] ?? declared;
	const here = view.resources.map((r) => r.name);
	const choices = [
		...(here.includes(declared) || declared === exclude ? [] : [declared]),
		...here.filter((name) => name !== exclude),
	];
	const editable = !context.readOnly && bindingsLocked(context) === null && context.config.state === "ready";
	return (
		<select
			className="input editor-select"
			aria-label={label}
			value={placeholder ? "" : current}
			disabled={!editable || context.busy}
			onChange={(event) => {
				const next = event.target.value;
				if (next && next !== current) context.onApply({ [declared]: next });
			}}
		>
			{placeholder && <option value="">{placeholder}</option>}
			{choices.map((name) => {
				const refusal = name === current ? null : bindRefusal(answers, declared, name);
				const state = name === current ? null : stateRefusal(context, name);
				const found = context.view.resources.find((r) => r.name === name);
				// What answers it now says how it stands beside the choice; the others warn before choosing.
				const warning = found && name !== current ? targetWarning(found) : null;
				const missing = !here.includes(name);
				return (
					<option key={name} value={name} disabled={refusal !== null || state !== null}>
						{name}
						{missing ? " (its own name, no database yet)" : ""}
						{refusal ? ` (already answers ${refusal.others.join(", ")})` : ""}
						{state ? ` (${state.short})` : ""}
						{warning && !refusal && !state ? ` (⚠ ${warning.short}: blocks the next deploy)` : ""}
					</option>
				);
			})}
		</select>
	);
}

/** Why the database `name` here may take no new name from its state (being deleted, say), if it may not. */
const stateRefusal = (context: DrawerContext, name: string) => {
	const found = context.view.resources.find((r) => r.name === name);
	return found ? targetRefusal(found) : null;
};

/**
 * Each database here that could answer `declared` instead, as a menu: one
 * that would be refused is listed, saying why (it answers another name, or
 * is being deleted). A database still being created can be chosen: the
 * deploy waits for it.
 */
export function answerWith(declared: string, context: DrawerContext, except?: string): MenuItem[] {
	const { view, answers } = context;
	return view.resources
		.filter((r) => r.name !== except && r.name !== (answers[declared] ?? declared))
		.map((r): MenuItem => {
			const refusal = bindRefusal(answers, declared, r.name);
			const state = targetRefusal(r);
			const warning = state || refusal ? null : targetWarning(r);
			return {
				key: r.name,
				label: r.name,
				detail: state
					? state.reason
					: refusal
						? `Already answers ${listWords(refusal.others)}`
						: warning
							? warning.reason
							: r.boundAs.length === 0
								? "Answers no name now"
								: undefined,
				icon: <DatabaseIcon size={16} />,
				disabled: state !== null || refusal !== null,
				warning: warning !== null,
				onSelect: () => context.onApply({ [declared]: r.name }),
			};
		});
}

/** One declared name's row: what answers it, how that stands, and the choice of another. */
export function NameRow({ declared, context }: { readonly declared: string; readonly context: DrawerContext }) {
	const binding = context.view.bindings.find((b) => b.declared === declared);
	const state = binding ? BINDING_STATE[binding.state] : null;
	const shown =
		binding?.state === "shared" && binding.sharedFrom
			? { tone: "ok" as const, label: `Shares ${binding.sharedFrom}'s` }
			: state;
	const target = binding
		? context.view.resources.some((r) => r.name === binding.resource)
			? databaseId(binding.resource)
			: nameId(binding.resource)
		: null;
	return (
		<li>
			<span className="canvas-row-name">
				<strong>{declared}</strong>
				{context.saving.has(declared) ? (
					<Pill tone="accent">Saving…</Pill>
				) : (
					shown && <Pill tone={shown.tone}>{shown.label}</Pill>
				)}
			</span>
			<span className="canvas-row-controls">
				<AnswerSelect
					declared={declared}
					context={context}
					label={`Database that answers ${declared}`}
				/>
				{binding?.state === "missing" && !context.readOnly && (
					<Button size="sm" onClick={() => context.onAdd(binding.resource)}>
						Add database {binding.resource}
					</Button>
				)}
				{target && (
					<Button size="sm" tone="ghost" onClick={() => context.onOpenCard(target)}>
						Open
					</Button>
				)}
			</span>
			{binding?.problem &&
				(binding.state === "removal-failed" ||
					binding.state === "foreign" ||
					binding.state === "conflict") && (
					<span className="resource-caption">{binding.problem}</span>
				)}
		</li>
	);
}

/** What answers a declared name today, in words: "Analytics", "Archive (bound)", or that nothing does yet. */
export function answeredBy(context: DrawerContext, declared: string): string {
	const answer = context.answers[declared] ?? declared;
	if (!context.view.resources.some((r) => r.name === answer)) return "No database answers it yet";
	return answer === declared ? `Answered by ${answer}` : `Answered by ${answer} (bound)`;
}

/** A button that opens a menu just under it. */
export function MenuButton({
	label,
	menuLabel,
	items,
	disabled,
}: {
	readonly label: string;
	readonly menuLabel: string;
	readonly items: () => readonly MenuItem[];
	readonly disabled?: boolean;
}) {
	const [at, setAt] = useState<{ x: number; y: number } | null>(null);
	return (
		<>
			<Button
				size="sm"
				disabled={disabled}
				aria-haspopup="menu"
				aria-expanded={at !== null}
				onClick={(event) => {
					const box = event.currentTarget.getBoundingClientRect();
					setAt({ x: box.left, y: box.bottom + 4 });
				}}
			>
				{label}
			</Button>
			{at && <Menu label={menuLabel} at={at} items={items()} onClose={() => setAt(null)} />}
		</>
	);
}

/**
 * The names a database answers, each with one Move… menu of the databases
 * that could take it (those that would be refused shown, and why), then a
 * menu of the other names it could answer instead, with what answers each.
 */
export function DatabaseAnswers({
	resource,
	context,
}: {
	readonly resource: Instances["resources"][number];
	readonly context: DrawerContext;
}) {
	const { view, answers } = context;
	const phase = phaseOf(resource);
	const locked = bindingsLocked(context);
	const editable = !context.readOnly && locked === null && context.config.state === "ready";
	// One being deleted answers nothing new; what it answers now can still be moved off it.
	const others = beingDeleted(resource)
		? []
		: view.bindings.filter((b) => b.resource !== resource.name);
	const here = view.resources.map((r) => r.name);
	const moveItems = (declared: string): MenuItem[] => [
		...(declared !== resource.name
			? [
					((): MenuItem => {
						const home = view.resources.find((r) => r.name === declared);
						const refusal = home ? targetRefusal(home) : null;
						const warning = home ? targetWarning(home) : null;
						return {
							key: `home:${declared}`,
							label: `Back to ${declared}`,
							detail: refusal
								? refusal.reason
								: warning
									? `Its own database. ${warning.reason}`
									: home
										? "Its own database"
										: "Its own name: no database yet, so deploying waits for one",
							icon: <LinksIcon />,
							disabled: refusal !== null,
							warning: warning !== null,
							onSelect: () => context.onApply({ [declared]: declared }),
						};
					})(),
				]
			: []),
		...answerWith(declared, context, resource.name).filter((item) => item.key !== declared),
	];
	return (
		<>
			<section className="resource-panel-section">
				<h4>Names it answers</h4>
				{resource.boundAs.length ? (
					<ul className="canvas-rows">
						{resource.boundAs.map((declared) => (
							<li key={declared}>
								<span className="canvas-row-name">
									<strong>{declared}</strong>
									<span className="muted">→ this database</span>
									{context.saving.has(declared) ? (
										<Pill tone="accent">Saving…</Pill>
									) : (
										<Pill tone={phase.tone}>{phase.label}</Pill>
									)}
								</span>
								{editable && (
									<span className="canvas-row-controls">
										<MenuButton
											label="Move…"
											menuLabel={`Move ${declared} to`}
											disabled={context.busy}
											items={() => moveItems(declared)}
										/>
									</span>
								)}
								{declared === resource.name && (
									<span className="resource-caption">
										By its name: {resource.name} answers {declared} unless {declared} is bound elsewhere.
									</span>
								)}
							</li>
						))}
					</ul>
				) : (
					<p className="small muted">
						{resource.name} answers no name the application declares, so the
						application does not use it.
					</p>
				)}
			</section>
			{editable && others.length > 0 && (
				<section className="resource-panel-section">
					<div className="canvas-line">
						<h4>Answer another name</h4>
						<MenuButton
							label="Answer a name…"
							menuLabel={`Names ${resource.name} could answer`}
							disabled={context.busy}
							items={() =>
								others.map((binding): MenuItem => {
									const refusal = bindRefusal(answers, binding.declared, resource.name);
									return {
										key: binding.declared,
										label: binding.declared,
										detail: refusal
											? `${resource.name} already answers ${listWords(refusal.others)}`
											: answeredBy(context, binding.declared),
										icon: <LinksIcon />,
										disabled: refusal !== null,
										onSelect: () => context.onApply({ [binding.declared]: resource.name }),
									};
								})
							}
						/>
					</div>
					<p className="small muted">
						The line moves at once; the application uses {resource.name} for it
						from the next deploy. A database answers one declared name.
					</p>
				</section>
			)}
			{locked && (
				<section className="resource-panel-section">
					<p className="small muted">{locked}</p>
				</section>
			)}
		</>
	);
}

