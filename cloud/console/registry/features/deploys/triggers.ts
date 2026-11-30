import { type SourceIdentity, sourceIdentity, sourceKey } from "telos/platform";
import {
	type StoredFields,
	storedFields,
	unreadableRecord,
} from "~registry/domain/execution.ts";

/**
 * Why a deploy run exists, with the facts each reason needs. Which request
 * each can be why of is `Submission` in runs.ts: the facts a trigger
 * restates (environment, commit, pull request, preview) are its request's,
 * and a run is made from its request (`pushRun`, `pullRun`, `closedRun`,
 * `expiredRun`) or refused when they disagree (`triggerProblem`). An automatic
 * run (a push, a pull request, its closing, a preview's expiry) has a
 * delivery key derived from its trigger by `deliveryKey`: a second request
 * with the same key is the same run, so the worker passes that find the
 * same GitHub state queue it once. A run asked for by hand (a deploy,
 * retry, rollback, a forced preview redeploy, or an operator's removal of
 * a preview) has no key.
 */
export type Trigger =
	| {
			/** The environment's branch moved to `sha`, which deploys on push. */
			readonly kind: "push";
			readonly environment: string;
			readonly sha: string;
			/**
			 * The deployment-settings revision the key was made with. Part of
			 * the key only; whether a run deployed the current settings is read
			 * from `request.settingsRevision`.
			 */
			readonly revision: string;
			/**
			 * The repository and directory deployed: the request's own
			 * (`sourceIdentity` of its frozen source), part of the key, so a
			 * project pointed at another source at the same commit and settings
			 * deploys again.
			 */
			readonly source: SourceIdentity;
			/** Set when an earlier run took this key: the run that was newest then, so the key is new. */
			readonly after?: string;
	  }
	| {
			/** A pull request's head is `sha`: deploy its preview. */
			readonly kind: "pull";
			readonly number: number;
			readonly sha: string;
			/** As on `push`. */
			readonly revision: string;
			/** As on `push`: the pull request's number is one only within its repository. */
			readonly source: SourceIdentity;
			/** Set once the pull request was closed and reopened: the run that removed its preview then. */
			readonly reopened?: string;
			/** As on `push`. */
			readonly after?: string;
	  }
	| {
			/**
			 * The pull request's preview, as it stands, is closed: the pull
			 * request was closed (or merged), or it now targets another
			 * environment's branch than its preview's base (retargeted). The
			 * name says the first; it means both. Remove the preview its run
			 * `follows` deployed, only while that preview exists
			 * (`previewExists`). A preview's base never changes, so a
			 * retargeted pull request's preview is removed as on closing and
			 * deployed again on its new base, as on reopening.
			 */
			readonly kind: "closed";
			readonly number: number;
			readonly follows: string;
	  }
	| {
			/** The preview's lifetime ended at `expiresAt`: remove it. */
			readonly kind: "expired";
			readonly preview: string;
			readonly expiresAt: string;
	  }
	| {
			/**
			 * Someone asked for it: a deploy or retry by hand, a rollback, a
			 * forced preview redeploy, or an operator's confirmed removal of a
			 * preview (`removePreview`), which may run with inputs built from
			 * what is known now rather than ones proven by its receipt.
			 */
			readonly kind: "manual";
	  };

/** The key that makes an automatic run's request idempotent, or undefined for one asked for by hand. The only place a key is made. */
export function deliveryKey(trigger: Trigger): string | undefined {
	const after = (key: string, run: string | undefined) =>
		run === undefined ? key : `${key}:after:${run}`;
	const source = (identity: SourceIdentity) => `:in:${sourceKey(identity)}`;
	switch (trigger.kind) {
		case "push":
			return after(
				`branch:${trigger.environment}:${trigger.sha}:${trigger.revision}${source(trigger.source)}`,
				trigger.after,
			);
		case "pull":
			return after(
				`pr:${trigger.number}:${trigger.sha}:${trigger.revision}${source(trigger.source)}${
					trigger.reopened === undefined ? "" : `:reopened:${trigger.reopened}`
				}`,
				trigger.after,
			);
		case "closed":
			return `closed:${trigger.number}:${trigger.follows}`;
		case "expired":
			return `expired:${trigger.preview}:${trigger.expiresAt}`;
		case "manual":
			return undefined;
	}
}

/** A stored trigger, which is in one of its current shapes, or rejected (`unreadableRecord`, naming `where`). */
export function decodeTrigger(stored: unknown, where: string): Trigger {
	const fields = storedFields(stored);
	const bad = (what: string) =>
		unreadableRecord(where, `its trigger's ${what}`);
	if (!fields) throw bad("shape");
	const text = (field: string) => {
		const value = fields[field];
		if (typeof value !== "string") throw bad(field);
		return value;
	};
	const number = () => {
		if (!Number.isInteger(fields.number)) throw bad("number");
		return fields.number as number;
	};
	const optional = (field: "after" | "reopened") => {
		if (fields[field] === undefined) return {};
		return { [field]: text(field) };
	};
	const source = (from: StoredFields | undefined) => {
		if (
			typeof from?.repository !== "string" ||
			typeof from.directory !== "string"
		)
			throw bad("source");
		return sourceIdentity({
			repository: from.repository,
			directory: from.directory,
		});
	};
	switch (fields.kind) {
		case "push":
			return {
				kind: "push",
				environment: text("environment"),
				sha: text("sha"),
				revision: text("revision"),
				source: source(storedFields(fields.source)),
				...optional("after"),
			};
		case "pull":
			return {
				kind: "pull",
				number: number(),
				sha: text("sha"),
				revision: text("revision"),
				source: source(storedFields(fields.source)),
				...optional("reopened"),
				...optional("after"),
			};
		case "closed":
			return { kind: "closed", number: number(), follows: text("follows") };
		case "expired":
			return {
				kind: "expired",
				preview: text("preview"),
				expiresAt: text("expiresAt"),
			};
		case "manual":
			return { kind: "manual" };
		default:
			throw bad("kind");
	}
}
