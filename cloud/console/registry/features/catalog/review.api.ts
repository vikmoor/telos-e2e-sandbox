import {
	type ApplicationModel,
	diffModels,
	type ModelDiff,
	type StoryboardReport,
} from "@telos/compiler";
import { api, ok } from "telos/api";
import { authorize } from "~registry/access/authorize.ts";
import {
	type ConsoleStoryboardReport,
	flattenStoryboardReport,
} from "~registry/domain/review.ts";
import { hostPort } from "~registry/ports/host/host.port.ts";

/**
 * The rich domain model recorded for one build fingerprint, with an optional
 * semantic diff against a baseline build (for PR blast-radius review).
 */
export const getDomainModel = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/models/:fingerprint",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: {
		readonly project: string;
		readonly fingerprint: string;
		readonly compareTo?: string;
	}) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const model = (await hostPort.records.getModel?.(
			input.project,
			input.fingerprint,
		)) as ApplicationModel | undefined;
		if (!model) {
			return ok({
				model: null as ApplicationModel | null,
				diff: null as ModelDiff | null,
			});
		}
		let diff: ModelDiff | null = null;
		if (input.compareTo && input.compareTo !== input.fingerprint) {
			const baseline = (await hostPort.records.getModel?.(
				input.project,
				input.compareTo,
			)) as ApplicationModel | undefined;
			if (baseline) {
				diff = diffModels(baseline, model, input.compareTo.slice(0, 12));
			}
		}
		return ok({
			model: model as ApplicationModel | null,
			diff,
		});
	},
);

/** Recorded Test-Driven Storyboard traces for one build fingerprint, if captured. */
export const getStoryboard = api(
	{
		mode: "query",
		expose: true,
		method: "GET",
		path: "/projects/:project/storyboards/:fingerprint",
		errors: { unauthorized: 401, forbidden: 403 },
	},
	async (input: { readonly project: string; readonly fingerprint: string }) => {
		const auth = await authorize();
		if (!auth.ok) return auth;
		const stored = (await hostPort.records.getStoryboard?.(
			input.project,
			input.fingerprint,
		)) as StoryboardReport | undefined;
		return ok({
			storyboard: (stored
				? flattenStoryboardReport(stored)
				: null) as ConsoleStoryboardReport | null,
		});
	},
);
