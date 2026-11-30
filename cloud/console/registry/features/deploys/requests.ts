/**
 * What a deploy is asked to do, and why: its frozen request, the trigger it
 * is made for, and the rules that pair the two.
 */
import {
	type EnvironmentTarget,
	type PreviewTarget,
	pullRequestNumber,
	pullRequestPreviewName,
	type SourceIdentity,
	type StoredConfigDocument,
	sameSource,
	type Target,
} from "telos/platform";
import type { ExecutionStatus } from "~registry/domain/execution.ts";
import { requestSource } from "./sources.ts";
import type { Trigger } from "./triggers.ts";

/** The exact code a deploy runs. */
export type DeploySource = {
	readonly repository: string;
	readonly directory: string;
	readonly sha: string;
	readonly branch?: string;
	/** The pull request a preview deploys. */
	readonly number?: number;
	readonly installationId?: number;
};
/**
 * What each origin needs on record: a pull request deploys or removes a
 * preview of its own number; a push names the branch it came from and
 * deploys an environment, never a preview (no preview is made for a
 * branch); one by hand may target anything.
 */
export type DeployOriginated =
	| {
			readonly origin: "pr";
			readonly target: PreviewTarget;
			readonly source: DeploySource & { readonly number: number };
	  }
	| {
			readonly origin: "branch";
			readonly target: EnvironmentTarget;
			readonly source: DeploySource & { readonly branch: string };
	  }
	| {
			readonly origin: "manual";
			readonly target: Target;
			readonly source: DeploySource;
	  };
/** The settings a deploy was requested with. */
type FrozenSettings = {
	readonly project: string;
	/**
	 * The settings document as it was when the deploy was requested, in the
	 * shape it was stored then. Read it through `frozenConfig`.
	 */
	readonly config: StoredConfigDocument;
	/** The target's deployment settings as one revision (see `deploymentSettingsRevision`). */
	readonly settingsRevision: string;
};
/** The earlier deploy a rollback makes live again. */
export type RollbackOf = { readonly of: string };
/**
 * A deploy's frozen inputs, as read from a run. Retries and rollbacks run
 * these again, never current settings. A deploy puts the commit up; a
 * destroy removes what the target has. Only a deploy by hand of an
 * environment can be a rollback.
 */
export type DeployRequest =
	| (FrozenSettings &
			DeployOriginated & {
				readonly action: "deploy";
				readonly rollback?: undefined;
			})
	| (FrozenSettings & {
			readonly action: "deploy";
			readonly origin: "manual";
			readonly target: EnvironmentTarget;
			readonly source: DeploySource;
			/** This deploy makes an earlier one live again: that deploy's id. */
			readonly rollback: RollbackOf;
	  })
	| (FrozenSettings &
			DeployOriginated & {
				readonly action: "destroy";
				readonly rollback?: undefined;
			});
export type DeployAction = DeployRequest["action"];
export type DeployStatus = ExecutionStatus;

/** Who asked for a request and what it targets and runs, without what it does. */
function originated(request: DeployRequest): DeployOriginated {
	switch (request.origin) {
		case "pr":
			return { origin: "pr", target: request.target, source: request.source };
		case "branch":
			return {
				origin: "branch",
				target: request.target,
				source: request.source,
			};
		default:
			return {
				origin: "manual",
				target: request.target,
				source: request.source,
			};
	}
}

/** A request that removes its target. */
export type Removal = Extract<DeployRequest, { readonly action: "destroy" }>;

/** Remove what an earlier request deployed: the same target, source, and frozen settings, as a destroy. */
export function destroyRequest(previous: DeployRequest): Removal {
	return {
		project: previous.project,
		config: previous.config,
		settingsRevision: previous.settingsRevision,
		...originated(previous),
		action: "destroy",
	};
}

/** Make an earlier successful deploy of an environment live again: its commit and frozen settings, deployed by hand. */
export function rollbackRequest(
	earlier: DeployRequest,
	target: EnvironmentTarget,
	of: string,
): DeployRequest {
	return {
		project: earlier.project,
		config: earlier.config,
		settingsRevision: earlier.settingsRevision,
		action: "deploy",
		origin: "manual",
		target,
		source: earlier.source,
		rollback: { of },
	};
}
type TriggerOf<K extends Trigger["kind"]> = Extract<
	Trigger,
	{ readonly kind: K }
>;
/** A deploy of an environment's branch head: what a push triggers. */
export type BranchDeploy = Extract<
	DeployRequest,
	{ readonly action: "deploy"; readonly origin: "branch" }
>;
/** A deploy of a pull request's preview: what a pull request's head triggers. */
export type PullDeploy = Extract<
	DeployRequest,
	{ readonly action: "deploy"; readonly origin: "pr" }
>;
/** The removal of a preview: what a pull request's closing, or a preview's expiry, triggers. */
export type PreviewRemoval = Removal & { readonly target: PreviewTarget };
/**
 * A request with why it is made. Paired as only they can be (`triggerProblem`):
 * a push deploys an environment's branch, a pull request's head deploys
 * its preview, its closing and a preview's expiry remove a preview, and a
 * request made by hand can be anything; the facts a trigger restates (the
 * environment, commit, pull request, or preview) are the request's own.
 */
export type Submission = {
	readonly request: DeployRequest;
	readonly trigger: Trigger;
};

/**
 * Why `trigger` cannot be why `request` is made, or undefined when it can:
 * the pairing `Submission` describes, and the facts the trigger restates
 * agreeing with the request's. `submit` refuses a pair that disagrees, and
 * a stored run with one is unreadable.
 */
export function triggerProblem(
	request: DeployRequest,
	trigger: Trigger,
): string | undefined {
	const { target, source } = request;
	const sourceAgrees = (named: SourceIdentity) =>
		sameSource(named, requestSource(request));
	const fits = (() => {
		switch (trigger.kind) {
			case "manual":
				return true;
			case "push":
				return (
					request.action === "deploy" &&
					request.origin === "branch" &&
					target.kind === "environment" &&
					trigger.environment === target.name &&
					trigger.sha === source.sha &&
					sourceAgrees(trigger.source)
				);
			case "pull":
				return (
					request.action === "deploy" &&
					request.origin === "pr" &&
					target.kind === "preview" &&
					target.name === pullRequestPreviewName(trigger.number) &&
					trigger.number === source.number &&
					trigger.sha === source.sha &&
					sourceAgrees(trigger.source)
				);
			case "closed":
				return (
					request.action === "destroy" &&
					target.kind === "preview" &&
					target.name === pullRequestPreviewName(trigger.number) &&
					trigger.number === (source.number ?? pullRequestNumber(target.name))
				);
			case "expired":
				return (
					request.action === "destroy" &&
					target.kind === "preview" &&
					trigger.preview === target.name
				);
		}
	})();
	return fits
		? undefined
		: `A ${trigger.kind} trigger cannot ${request.action === "destroy" ? "remove" : "deploy"} ${target.kind} ${target.name} from origin ${request.origin}${"sha" in trigger ? ` at ${source.sha}` : ""}.`;
}

/** The delivery key's own parts: what an automatic trigger adds to the facts its request already holds. */
export type AutomaticKey = {
	/** As on the `push` and `pull` triggers. */
	readonly revision: string;
	/** For a pull request: the run that removed its preview when it was closed, once reopened. */
	readonly reopened?: string;
	readonly after?: string;
};

/** A push's run of a branch deploy: its environment and commit are the request's. */
export function pushRun(
	request: BranchDeploy,
	key: AutomaticKey,
): readonly [BranchDeploy, TriggerOf<"push">] {
	return [
		request,
		{
			kind: "push",
			environment: request.target.name,
			sha: request.source.sha,
			revision: key.revision,
			source: requestSource(request),
			...(key.after !== undefined ? { after: key.after } : {}),
		},
	];
}

/** A pull request's run of its preview's deploy: its number and commit are the request's. */
export function pullRun(
	request: PullDeploy,
	key: AutomaticKey,
): readonly [PullDeploy, TriggerOf<"pull">] {
	return [
		request,
		{
			kind: "pull",
			number: request.source.number,
			sha: request.source.sha,
			revision: key.revision,
			source: requestSource(request),
			...(key.reopened !== undefined ? { reopened: key.reopened } : {}),
			...(key.after !== undefined ? { after: key.after } : {}),
		},
	];
}

/** A closed pull request's removal of its preview, following the deploy run `follows`: its number is the request's. */
export function closedRun(
	request: PreviewRemoval,
	follows: string,
): readonly [PreviewRemoval, TriggerOf<"closed">] {
	const number =
		request.source.number ?? pullRequestNumber(request.target.name);
	if (number === undefined)
		throw new Error(
			`${request.target.name} is not a pull request's preview, so no pull request's closing removes it.`,
		);
	return [request, { kind: "closed", number, follows }];
}

/** An expired preview's removal: the preview is the request's target. */
export function expiredRun(
	request: PreviewRemoval,
	expiresAt: string,
): readonly [PreviewRemoval, TriggerOf<"expired">] {
	return [
		request,
		{ kind: "expired", preview: request.target.name, expiresAt },
	];
}

/** The removal of the preview an earlier request deployed or removed, or undefined when it targeted an environment. */
export function previewRemoval(
	previous: DeployRequest,
): PreviewRemoval | undefined {
	const removal = destroyRequest(previous);
	const { target } = removal;
	// A branch's request is of an environment (`DeployOriginated`).
	if (target.kind !== "preview" || removal.origin === "branch")
		return undefined;
	return { ...removal, target };
}
