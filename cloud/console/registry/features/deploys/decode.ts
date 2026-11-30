/** The stored record of one deploy run, and how it is read back in its one current shape. */
import { isTarget, type StoredConfigDocument } from "telos/platform";
import {
	decodeExecution,
	type Failed,
	type Queued,
	type Running,
	type StoredFields,
	type Succeeded,
	storedFields,
	unreadableRecord,
} from "~registry/domain/execution.ts";
import {
	type DeployOriginated,
	type DeployRequest,
	type Submission,
	triggerProblem,
} from "./requests.ts";
import type { DeploySummary } from "./summary.ts";
import { decodeTrigger } from "./triggers.ts";

/** Where a running or failed deploy is before its build: reading requirements, checking settings, starting the build. */
export type RunPhase = "requirements" | "configuration" | "preparing";
/** A run's execution: a running one is reading requirements or preparing; a failed one says where it stopped. */
export type RunState =
	| Queued
	| (Running & { readonly phase?: "requirements" | "preparing" })
	/** A deploy that succeeded holds a summary of the receipt it wrote. */
	| (Succeeded & { readonly receipt?: DeploySummary })
	| (Failed & { readonly phase?: RunPhase });
/** The stored record of one deploy: its frozen request, why it exists (`Submission`), and how it went. */
export type Run = {
	readonly id: string;
	readonly createdAt: string;
	readonly reported?: boolean;
} & Submission &
	RunState;
/** A run's own fields, without its execution state. */
export function runFields(
	run: Submission & {
		readonly id: string;
		readonly createdAt: string;
		readonly reported?: boolean | undefined;
	},
) {
	return {
		id: run.id,
		request: run.request,
		trigger: run.trigger,
		createdAt: run.createdAt,
		...(run.reported !== undefined ? { reported: run.reported } : {}),
	};
}

/** Why a stored request cannot be read, naming `what`. */
const badRequest = (where: string, what: string) =>
	unreadableRecord(where, `its request's ${what}`);

/** A stored request's source, field by field. */
function decodeSource(stored: StoredFields | undefined, where: string) {
	const { repository, directory, sha, branch, number, installationId } =
		stored ?? {};
	if (
		typeof repository !== "string" ||
		typeof directory !== "string" ||
		typeof sha !== "string" ||
		(branch !== undefined && typeof branch !== "string") ||
		(number !== undefined && !Number.isInteger(number)) ||
		(installationId !== undefined && !Number.isInteger(installationId))
	)
		throw badRequest(where, "source");
	return {
		repository,
		directory,
		sha,
		...(typeof branch === "string" ? { branch } : {}),
		...(typeof number === "number" ? { number } : {}),
		...(typeof installationId === "number" ? { installationId } : {}),
	};
}

/** A stored request's origin, target and source, as each origin needs them. */
function decodeOrigin(stored: StoredFields, where: string): DeployOriginated {
	const { origin, target } = stored;
	if (!isTarget(target)) throw badRequest(where, "target");
	const source = decodeSource(storedFields(stored.source), where);
	if (
		origin === "pr" &&
		target.kind === "preview" &&
		source.number !== undefined
	)
		return { origin, target, source: { ...source, number: source.number } };
	if (
		origin === "branch" &&
		target.kind === "environment" &&
		source.branch !== undefined
	)
		return { origin, target, source: { ...source, branch: source.branch } };
	if (origin === "manual") return { origin, target, source };
	throw badRequest(where, "origin");
}

/** A stored request, in its one current shape, or rejected (`unreadableRecord`). */
function decodeRequest(
	stored: StoredFields | undefined,
	where: string,
): DeployRequest {
	if (!stored) throw badRequest(where, "shape");
	const { project, action, settingsRevision } = stored;
	const config = storedFields(stored.config);
	if (
		typeof project !== "string" ||
		typeof settingsRevision !== "string" ||
		!config
	)
		throw badRequest(where, "settings");
	// Sealed as frozen: read as settings only through `frozenConfig`, which checks its shape.
	const settings = {
		project,
		config: config as StoredConfigDocument,
		settingsRevision,
	};
	const origin = decodeOrigin(stored, where);
	if (stored.rollback !== undefined) {
		const of = storedFields(stored.rollback)?.of;
		if (
			typeof of !== "string" ||
			action !== "deploy" ||
			origin.origin !== "manual" ||
			origin.target.kind !== "environment"
		)
			throw badRequest(where, "rollback");
		return {
			...settings,
			action,
			origin: "manual",
			target: origin.target,
			source: origin.source,
			rollback: { of },
		};
	}
	if (action === "deploy") return { ...settings, ...origin, action };
	if (action === "destroy") return { ...settings, ...origin, action };
	throw badRequest(where, "action");
}

const PHASES: readonly unknown[] = [
	"requirements",
	"configuration",
	"preparing",
];

/**
 * A stored run, in its one current shape, or rejected
 * (`unreadableRecord`): a request, a trigger that pairs with it
 * (`triggerProblem`), and an execution state with what it keeps (a
 * running run's phase before its build, a failed one's step it stopped
 * at, a succeeded deploy's receipt).
 */
function decodeRun(stored: unknown): Run {
	const fields = storedFields(stored);
	const where = `The stored deploy run ${typeof fields?.id === "string" ? fields.id : "(no id)"}`;
	if (
		!fields ||
		typeof fields.id !== "string" ||
		typeof fields.createdAt !== "string" ||
		(fields.reported !== undefined && typeof fields.reported !== "boolean")
	)
		throw unreadableRecord(where, "its id, creation, or report");
	const request = decodeRequest(storedFields(fields.request), where);
	const trigger = decodeTrigger(fields.trigger, where);
	const problem = triggerProblem(request, trigger);
	if (problem) throw unreadableRecord(where, problem);
	const base = runFields({
		id: fields.id,
		request,
		trigger,
		createdAt: fields.createdAt,
		reported: fields.reported,
	});
	const state = decodeExecution(fields, where);
	const { phase, receipt } = fields;
	if (phase !== undefined && !PHASES.includes(phase))
		throw unreadableRecord(where, "phase");
	switch (state.status) {
		case "running":
			if (phase === "configuration") throw unreadableRecord(where, "phase");
			return {
				...base,
				...state,
				...(phase !== undefined
					? { phase: phase as "requirements" | "preparing" }
					: {}),
			};
		case "failed":
			return {
				...base,
				...state,
				...(phase !== undefined ? { phase: phase as RunPhase } : {}),
			};
		case "succeeded": {
			const summary = storedFields(receipt);
			if (phase !== undefined || (receipt !== undefined && !summary))
				throw unreadableRecord(where, "phase or receipt");
			// Written by this console from the deploy's receipt (`summarize`), and only shown.
			return {
				...base,
				...state,
				...(summary ? { receipt: summary as DeploySummary } : {}),
			};
		}
		default:
			if (phase !== undefined) throw unreadableRecord(where, "phase");
			return { ...base, ...state };
	}
}
export function parseRuns(raw: string | undefined): Run[] {
	const stored: unknown = JSON.parse(raw ?? "[]");
	if (!Array.isArray(stored))
		throw unreadableRecord("The stored deploy runs", "not a list");
	return stored.map(decodeRun);
}
