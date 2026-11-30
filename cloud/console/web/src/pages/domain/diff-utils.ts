import type {
	ConsoleDomainDiff,
	ConsoleDomainModel,
} from "./DomainGraphView.tsx";
import type { ConsoleStoryboard } from "./StoryboardView.tsx";

export type LayerId =
	| "domain"
	| "application"
	| "boundaries"
	| "infrastructure";
export type DiffChange = ConsoleDomainDiff["changes"][number];

export type ResourceChange = {
	readonly kind: string;
	readonly path: string;
	readonly before?: string | undefined;
	readonly after?: string | undefined;
};

export type AppliedMigrationSummary = {
	readonly name: string;
	readonly applied: readonly string[];
};

export type GitHubContext = {
	readonly pullUrl: string;
	readonly sha: string;
	readonly baseSha?: string | undefined;
	readonly directory?: string | undefined;
};

export type PullRequestFile = {
	readonly filename: string;
	readonly status: "added" | "modified" | "removed" | "renamed";
	readonly additions: number;
	readonly deletions: number;
};

/** Strip internal compiler prefixes (`domain:`, `repository:`, `port:`, `module:`) for human titles. */
export function cleanTargetName(target: string): string {
	return target.replace(
		/^(domain|repository|reader|database|port|module):/u,
		"",
	);
}

/** Human-readable label for a change field, shared across LayeredDiffView and DomainGraphView. */
export function changeFieldLabel(change: DiffChange): string {
	if (change.field?.startsWith("method:")) {
		const m = change.field.slice("method:".length);
		if (change.kind === "added") return `Method added: ${m}`;
		if (change.kind === "removed") return `Method removed: ${m}`;
		return `Method changed: ${m}`;
	}
	if (change.field === "helpers") return "Helper / configuration";
	if (change.kind === "added") {
		if (change.category === "behavior_test") return "Behavioral test added";
		return `Added ${change.category}`;
	}
	if (change.kind === "removed") {
		if (change.category === "behavior_test") return "Behavioral test removed";
		return `Removed ${change.category}`;
	}
	switch (change.field) {
		case "bodyHash":
			return change.category === "domain" ? "Rule logic" : "Implementation";
		case "definition":
			return "Type / signature";
		case "inputSchemaSource":
			return "Input validation";
		case "inputType":
			return "Input type";
		case "outputType":
			return "Output type";
		case "errors":
			return "Declared errors";
		case "description":
			return "Documentation (JSDoc)";
		case "unitOfWork":
			return "Transaction boundary";
		case "calls":
			return "Downstream calls";
		case "enqueues":
			return "Enqueued jobs";
		case "ports":
			return "Port usage";
		case "idempotency":
			return "Idempotency";
		case "background":
			return "Background job";
		case "dependsOn":
			return "Declared dependencies";
		case "observedDependencies":
			return "Cross-module calls";
		case "methods":
			return "Interface contract";
		case "http":
			return "HTTP route";
		case "handlerHash":
			return "Handler logic";
		case "migrations":
			return "Database migrations";
		default:
			return change.field ? change.field : "Updated";
	}
}

export function riskMeta(risk: DiffChange["risk"]): {
	readonly label: string;
	readonly tone: "bad" | "warn" | "accent" | "ok" | undefined;
} {
	switch (risk) {
		case "breaking":
			return { label: "Breaking", tone: "bad" };
		case "migration":
			return { label: "Migration", tone: "bad" };
		case "behavior":
			return { label: "Behavior", tone: "warn" };
		case "boundary":
			return { label: "Boundary", tone: "warn" };
		case "logic":
			return { label: "Logic", tone: "accent" };
		case "additive":
			return { label: "Added", tone: "ok" };
		case "docs":
			return { label: "Docs", tone: undefined };
		default:
			return { label: "Changed", tone: "accent" };
	}
}

/** Build a GitHub blob URL pointing directly to a file & optional line (handling subdirectory repos and removed files). */
export function githubFileUrl(
	gh: GitHubContext | undefined,
	file: string | undefined,
	line?: number,
	opts?: { readonly removed?: boolean; readonly alreadyRepoRelative?: boolean },
): string | null {
	if (!gh || !file) return null;
	const m = gh.pullUrl.match(/^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/pull\/\d+/u);
	if (!m) return gh.pullUrl;
	const repoBase = m[1];
	const cleanDir =
		gh.directory && gh.directory !== "."
			? gh.directory.replace(/^\/+|\/+$/gu, "")
			: "";
	const cleanFile = file.replace(/^\/+/u, "");
	const relPath =
		opts?.alreadyRepoRelative ||
		!cleanDir ||
		cleanFile.startsWith(`${cleanDir}/`)
			? cleanFile
			: `${cleanDir}/${cleanFile}`;
	const ref = opts?.removed ? (gh.baseSha ?? gh.sha) : gh.sha;
	if (opts?.removed && !gh.baseSha) {
		return `${gh.pullUrl}/files`;
	}
	const hash = line && line > 0 ? `#L${line}` : "";
	return `${repoBase}/blob/${ref}/${relPath}${hash}`;
}

export type NumberedDiffLine = {
	readonly kind: "context" | "added" | "removed";
	readonly text: string;
	readonly oldLine?: number;
	readonly newLine?: number;
};

export type UnifiedDiffLine =
	| NumberedDiffLine
	| {
			readonly kind: "skip";
			readonly id: string;
			readonly skipped: number;
			readonly hidden: readonly NumberedDiffLine[];
	  };

/**
 * Compute an LCS line diff with line numbers and expandable collapsed context chunks.
 */
export function computeUnifiedDiff(
	before: string | undefined,
	after: string | undefined,
	contextLines = 2,
	startLine = 1,
): {
	readonly lines: readonly UnifiedDiffLine[];
	readonly added: number;
	readonly removed: number;
} {
	const a = before !== undefined && before !== "" ? before.split("\n") : [];
	const b = after !== undefined && after !== "" ? after.split("\n") : [];

	if (a.length === 0) {
		return {
			lines: b.map((text, idx) => ({
				kind: "added" as const,
				text,
				newLine: startLine + idx,
			})),
			added: b.length,
			removed: 0,
		};
	}
	if (b.length === 0) {
		return {
			lines: a.map((text, idx) => ({
				kind: "removed" as const,
				text,
				oldLine: startLine + idx,
			})),
			added: 0,
			removed: a.length,
		};
	}

	const m = a.length;
	const n = b.length;
	const raw: NumberedDiffLine[] = [];

	if (m * n > 90_000) {
		let pre = 0;
		while (pre < m && pre < n && a[pre] === b[pre]) pre++;
		let suf = 0;
		while (suf < m - pre && suf < n - pre && a[m - 1 - suf] === b[n - 1 - suf])
			suf++;
		for (let i = 0; i < pre; i++)
			raw.push({
				kind: "context",
				text: a[i] ?? "",
				oldLine: startLine + i,
				newLine: startLine + i,
			});
		for (let i = pre; i < m - suf; i++)
			raw.push({ kind: "removed", text: a[i] ?? "", oldLine: startLine + i });
		for (let i = pre; i < n - suf; i++)
			raw.push({ kind: "added", text: b[i] ?? "", newLine: startLine + i });
		for (let k = 0; k < suf; k++)
			raw.push({
				kind: "context",
				text: a[m - suf + k] ?? "",
				oldLine: startLine + m - suf + k,
				newLine: startLine + n - suf + k,
			});
	} else {
		const dp: Int32Array[] = Array.from(
			{ length: m + 1 },
			() => new Int32Array(n + 1),
		);
		for (let i = m - 1; i >= 0; i--) {
			const row = dp[i];
			const next = dp[i + 1];
			if (!row || !next) continue;
			for (let j = n - 1; j >= 0; j--) {
				row[j] =
					a[i] === b[j]
						? (next[j + 1] ?? 0) + 1
						: Math.max(next[j] ?? 0, row[j + 1] ?? 0);
			}
		}
		let i = 0;
		let j = 0;
		while (i < m && j < n) {
			if (a[i] === b[j]) {
				raw.push({
					kind: "context",
					text: a[i] ?? "",
					oldLine: startLine + i,
					newLine: startLine + j,
				});
				i++;
				j++;
			} else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
				raw.push({
					kind: "removed",
					text: a[i] ?? "",
					oldLine: startLine + i,
				});
				i++;
			} else {
				raw.push({ kind: "added", text: b[j] ?? "", newLine: startLine + j });
				j++;
			}
		}
		while (i < m) {
			raw.push({ kind: "removed", text: a[i] ?? "", oldLine: startLine + i });
			i++;
		}
		while (j < n) {
			raw.push({ kind: "added", text: b[j] ?? "", newLine: startLine + j });
			j++;
		}
	}

	let added = 0;
	let removed = 0;
	const keep = new Uint8Array(raw.length);
	for (let idx = 0; idx < raw.length; idx++) {
		const entry = raw[idx];
		if (entry && entry.kind !== "context") {
			if (entry.kind === "added") added++;
			else removed++;
			const start = Math.max(0, idx - contextLines);
			const end = Math.min(raw.length - 1, idx + contextLines);
			for (let k = start; k <= end; k++) keep[k] = 1;
		}
	}

	const out: UnifiedDiffLine[] = [];
	let hidden: NumberedDiffLine[] = [];
	let skipCounter = 0;
	const flushHidden = () => {
		if (hidden.length > 0) {
			out.push({
				kind: "skip",
				id: `skip-${skipCounter++}`,
				skipped: hidden.length,
				hidden,
			});
			hidden = [];
		}
	};
	for (let idx = 0; idx < raw.length; idx++) {
		const entry = raw[idx];
		if (keep[idx] && entry) {
			flushHidden();
			out.push(entry);
		} else if (entry) {
			hidden.push(entry);
		}
	}
	if (out.length > 0) flushHidden();

	return { lines: out, added, removed };
}

export type InlineSegment = {
	readonly text: string;
	readonly changed: boolean;
};

/**
 * Token-level LCS diff between a paired removed line and added line so
 * reviewers immediately spot `.max(320)` → `.max(254)` or an added SQL guard.
 */
export function computeInlineTokens(
	beforeLine: string,
	afterLine: string,
): {
	readonly before: readonly InlineSegment[];
	readonly after: readonly InlineSegment[];
} {
	const tokenize = (s: string): string[] =>
		s.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/gu) ?? [];
	const a = tokenize(beforeLine);
	const b = tokenize(afterLine);
	if (a.length * b.length > 25_000) {
		return {
			before: [{ text: beforeLine, changed: false }],
			after: [{ text: afterLine, changed: false }],
		};
	}
	const m = a.length;
	const n = b.length;
	const dp: Int32Array[] = Array.from(
		{ length: m + 1 },
		() => new Int32Array(n + 1),
	);
	for (let i = m - 1; i >= 0; i--) {
		const row = dp[i];
		const next = dp[i + 1];
		if (!row || !next) continue;
		for (let j = n - 1; j >= 0; j--) {
			row[j] =
				a[i] === b[j]
					? (next[j + 1] ?? 0) + 1
					: Math.max(next[j] ?? 0, row[j + 1] ?? 0);
		}
	}
	const beforeSegs: InlineSegment[] = [];
	const afterSegs: InlineSegment[] = [];
	const push = (list: InlineSegment[], text: string, changed: boolean) => {
		const last = list[list.length - 1];
		if (last && last.changed === changed) {
			list[list.length - 1] = { text: last.text + text, changed };
		} else {
			list.push({ text, changed });
		}
	};
	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (a[i] === b[j]) {
			push(beforeSegs, a[i] ?? "", false);
			push(afterSegs, b[j] ?? "", false);
			i++;
			j++;
		} else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
			push(beforeSegs, a[i] ?? "", true);
			i++;
		} else {
			push(afterSegs, b[j] ?? "", true);
			j++;
		}
	}
	while (i < m) push(beforeSegs, a[i++] ?? "", true);
	while (j < n) push(afterSegs, b[j++] ?? "", true);
	return { before: beforeSegs, after: afterSegs };
}

export function computeListDiff(
	before: string | undefined,
	after: string | undefined,
): {
	readonly added: readonly string[];
	readonly removed: readonly string[];
	readonly unchanged: readonly string[];
} {
	const prev = (before ?? "")
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean);
	const curr = (after ?? "")
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean);
	const prevSet = new Set(prev);
	const currSet = new Set(curr);
	return {
		added: curr.filter((x) => !prevSet.has(x)),
		removed: prev.filter((x) => !currSet.has(x)),
		unchanged: curr.filter((x) => prevSet.has(x)),
	};
}

/**
 * Compute all endpoints directly or transitively affected by a PR diff,
 * respecting method-level repository `usedBy` so unrelated callers aren't falsely flagged.
 */
export function computeAffectedEndpoints(
	model: ConsoleDomainModel,
	diff: ConsoleDomainDiff | null | undefined,
): {
	readonly direct: ReadonlySet<string>;
	readonly transitive: ReadonlySet<string>;
	readonly all: readonly string[];
	readonly reasonsByEndpoint: ReadonlyMap<string, readonly string[]>;
	readonly transitiveReasonsByEndpoint: ReadonlyMap<string, readonly string[]>;
	readonly changedRepoMethods: ReadonlySet<string>;
} {
	const direct = new Set<string>();
	const transitive = new Set<string>();
	const reasons = new Map<string, Set<string>>();
	const transitiveReasons = new Map<string, Set<string>>();
	const changedRepoMethods = new Set<string>();
	const addReason = (addr: string, reason: string, isTransitive: boolean) => {
		const set = reasons.get(addr) ?? new Set<string>();
		set.add(reason);
		reasons.set(addr, set);
		if (isTransitive) {
			const tSet = transitiveReasons.get(addr) ?? new Set<string>();
			tSet.add(reason);
			transitiveReasons.set(addr, tSet);
		}
	};

	const fallbackDomain = new Set<string>();
	const fallbackRepos = new Set<string>();
	const fallbackPorts = new Set<string>();

	for (const c of diff?.changes ?? []) {
		if (c.category === "endpoint") {
			direct.add(c.target);
			addReason(c.target, changeFieldLabel(c), false);
		} else if (c.category === "domain") {
			const name = cleanTargetName(c.target);
			if (c.usedBy && c.usedBy.length > 0) {
				for (const ep of c.usedBy) {
					transitive.add(ep);
					addReason(ep, `uses domain rule ${name}`, true);
				}
			} else {
				fallbackDomain.add(name);
			}
		} else if (c.category === "infrastructure") {
			const name = cleanTargetName(c.target);
			const method = c.field?.startsWith("method:")
				? c.field.slice("method:".length)
				: undefined;
			if (method) changedRepoMethods.add(`${name}.${method}`);
			if (c.usedBy && c.usedBy.length > 0) {
				for (const ep of c.usedBy) {
					transitive.add(ep);
					addReason(
						ep,
						method
							? `calls ${name}.${method}`
							: `uses ${c.target.split(":")[0]} ${name}`,
						true,
					);
				}
			} else if (c.target.startsWith("repository:") && !method) {
				fallbackRepos.add(name);
			}
		} else if (c.category === "port") {
			const name = cleanTargetName(c.target);
			if (c.usedBy && c.usedBy.length > 0) {
				for (const ep of c.usedBy) {
					transitive.add(ep);
					addReason(ep, `uses port ${name}`, true);
				}
			} else {
				fallbackPorts.add(name);
			}
		}
	}

	// Only fall back to model scans when `usedBy` wasn't populated (older recorded models).
	if (
		fallbackDomain.size > 0 ||
		fallbackRepos.size > 0 ||
		fallbackPorts.size > 0
	) {
		for (const mod of model.modules) {
			for (const ep of mod.endpoints) {
				for (const sym of ep.observedFlows?.domainSymbols ?? []) {
					if (fallbackDomain.has(sym)) {
						transitive.add(ep.address);
						addReason(ep.address, `uses domain rule ${sym}`, true);
					}
				}
				for (const repo of [
					...(ep.observedFlows?.repositories ?? []),
					...(ep.observedFlows?.unitOfWork ?? []).flatMap(
						(u) => u.repositories,
					),
				]) {
					if (fallbackRepos.has(repo)) {
						transitive.add(ep.address);
						addReason(ep.address, `uses repository ${repo}`, true);
					}
				}
				for (const port of ep.observedFlows?.ports ?? []) {
					if (fallbackPorts.has(port)) {
						transitive.add(ep.address);
						addReason(ep.address, `uses port ${port}`, true);
					}
				}
			}
		}
	}

	const all = [...new Set([...direct, ...transitive])].sort();
	const reasonsByEndpoint = new Map<string, readonly string[]>(
		[...reasons.entries()].map(([k, v]) => [k, [...v]]),
	);
	const transitiveReasonsByEndpoint = new Map<string, readonly string[]>(
		[...transitiveReasons.entries()].map(([k, v]) => [k, [...v]]),
	);
	return {
		direct,
		transitive,
		all,
		reasonsByEndpoint,
		transitiveReasonsByEndpoint,
		changedRepoMethods,
	};
}

type Scenario = ConsoleStoryboard["scenarios"][number];
type ScenarioStep = Scenario["steps"][number];

function stepFingerprint(s: ScenarioStep): string {
	return [
		s.kind,
		s.target,
		s.method ?? "",
		s.status,
		s.error?.code ?? "",
		String(s.meta?.idempotencyKey ?? ""),
		String(s.meta?.via ?? ""),
	].join("|");
}

/** Shared storyboard scenario diff classifier used by both LayeredDiffView and StoryboardView. */
export function classifyScenarioDiff(
	curr: Scenario,
	baseline: ConsoleStoryboard | null | undefined,
): {
	readonly state: "new" | "changed" | "unchanged";
	readonly changedStepIds: ReadonlySet<number>;
} {
	if (!baseline) return { state: "unchanged", changedStepIds: new Set() };
	const prev = baseline.scenarios.find(
		(s) => s.file === curr.file && s.name === curr.name,
	);
	if (!prev) {
		return {
			state: "new",
			changedStepIds: new Set(curr.steps.map((s) => s.id)),
		};
	}
	const prevSigs = prev.steps.map(stepFingerprint);
	const currSigs = curr.steps.map(stepFingerprint);
	const changedIds = new Set<number>();
	const prevCount = new Map<string, number>();
	for (const sig of prevSigs) prevCount.set(sig, (prevCount.get(sig) ?? 0) + 1);
	for (let i = 0; i < curr.steps.length; i++) {
		const sig = currSigs[i] ?? "";
		const remaining = prevCount.get(sig) ?? 0;
		if (remaining > 0) {
			prevCount.set(sig, remaining - 1);
		} else {
			const step = curr.steps[i];
			if (step) changedIds.add(step.id);
		}
	}
	if (
		prev.status !== curr.status ||
		prevSigs.length !== currSigs.length ||
		changedIds.size > 0
	) {
		return { state: "changed", changedStepIds: changedIds };
	}
	return { state: "unchanged", changedStepIds: new Set() };
}

/** Find scenarios that existed in the baseline storyboard but were deleted in this PR. */
export function findRemovedScenarios(
	curr: ConsoleStoryboard | null | undefined,
	baseline: ConsoleStoryboard | null | undefined,
): readonly Scenario[] {
	if (!baseline || !curr) return [];
	const currKeys = new Set(curr.scenarios.map((s) => `${s.file}::${s.name}`));
	return baseline.scenarios.filter(
		(s) => !currKeys.has(`${s.file}::${s.name}`),
	);
}

export type ProofVerdict =
	| "failing"
	| "unproven"
	| "regression_only"
	| "proven"
	| "loading"
	| "no_storyboards";

export type ScenarioWitness = {
	readonly scenario: Scenario;
	readonly diffState: "new" | "changed" | "unchanged";
	readonly witnessStepIds: ReadonlySet<number>;
	readonly witnessTags: readonly string[];
	readonly usesPortFake: boolean;
};

/**
 * Match a storyboard scenario against a slice's specific changes (repo methods,
 * idempotency keys, declared errors, enqueues, ports, or endpoint calls) so
 * proof reflects whether the specific change was actually witnessed.
 *
 * When `endpointAddresses` is non-empty, only steps occurring within (or directly
 * matching) those endpoints qualify, so multi-endpoint scenarios don't falsely
 * credit one caller's repository call to another caller.
 */
export function witnessScenarioForChanges(
	scenario: Scenario,
	endpointAddresses: readonly string[],
	changes: readonly DiffChange[],
	baseline: ConsoleStoryboard | null | undefined,
): ScenarioWitness | null {
	const epSet = new Set(endpointAddresses);
	const changedRepoMethods = new Set<string>();
	let wantsIdempotency = false;
	const changedPorts = new Set<string>();
	const changedEnqueues = new Set<string>();

	for (const c of changes) {
		if (c.category === "infrastructure" && c.field?.startsWith("method:")) {
			changedRepoMethods.add(
				`${cleanTargetName(c.target)}.${c.field.slice("method:".length)}`,
			);
		}
		if (c.field === "idempotency") {
			wantsIdempotency = true;
		}
		if (c.category === "port") changedPorts.add(cleanTargetName(c.target));
		if (c.field === "enqueues" && c.after) {
			for (const line of c.after.split("\n")) {
				if (line.trim()) changedEnqueues.add(line.trim());
			}
		}
	}

	// Map step parent ancestry so when checking a specific caller endpoint,
	// only child steps under that caller's invocation are credited to it.
	const parentById = new Map<number, number | null>();
	const matchedRootIds = new Set<number>();
	for (const step of scenario.steps) {
		parentById.set(step.id, step.parentId);
		if (
			(step.kind === "command" ||
				step.kind === "query" ||
				step.kind === "job") &&
			epSet.has(step.target)
		) {
			matchedRootIds.add(step.id);
		}
	}

	if (epSet.size > 0 && matchedRootIds.size === 0) return null;

	const isInScope = (stepId: number): boolean => {
		if (epSet.size === 0) return true;
		let cur: number | null | undefined = stepId;
		let guard = 0;
		while (cur !== null && cur !== undefined && guard < 64) {
			if (matchedRootIds.has(cur)) return true;
			cur = parentById.get(cur);
			guard++;
		}
		return false;
	};

	const witnessStepIds = new Set<number>();
	const tags = new Set<string>();
	let usesPortFake = false;

	for (const step of scenario.steps) {
		if (!isInScope(step.id)) continue;
		if (step.kind === "port") usesPortFake = true;
		if (matchedRootIds.has(step.id)) {
			witnessStepIds.add(step.id);
			if (step.status === "rejected" && step.error?.code) {
				tags.add(`error:${step.error.code}`);
			}
		}
		if (step.kind === "repository" && step.method) {
			const full = `${step.target}.${step.method}`;
			if (changedRepoMethods.has(full)) {
				witnessStepIds.add(step.id);
				tags.add(full);
			}
		}
		if (step.kind === "transaction" && step.meta?.idempotencyKey) {
			if (wantsIdempotency) {
				witnessStepIds.add(step.id);
				tags.add("idempotencyKey");
			}
		}
		if (step.kind === "port" && changedPorts.has(step.target)) {
			witnessStepIds.add(step.id);
			tags.add(`port:${step.target}`);
		}
		if (step.kind === "enqueue" && changedEnqueues.has(step.target)) {
			witnessStepIds.add(step.id);
			tags.add(`outbox:${step.target}`);
		}
	}

	if (epSet.size === 0 && witnessStepIds.size === 0) return null;

	const diff = classifyScenarioDiff(scenario, baseline);
	return {
		scenario,
		diffState: diff.state,
		witnessStepIds,
		witnessTags: [...tags],
		usesPortFake,
	};
}

export type SliceProof = {
	readonly verdict: ProofVerdict;
	readonly witnesses: readonly ScenarioWitness[];
	readonly newOrChangedCount: number;
	readonly failingCount: number;
	readonly gapNote: string | null;
};

/**
 * Compute an honest proof verdict distinguishing Intent proof (new/changed tests)
 * from Regression proof (unchanged baseline tests).
 *
 * - `mode: "intent"` (default): edited behavior with only unchanged tests is flagged `regression_only`.
 * - `mode: "regression"`: an unedited caller passes when unchanged scenarios witness it (`proven`).
 */
export function computeSliceProof(opts: {
	readonly endpointAddresses: readonly string[];
	readonly changes: readonly DiffChange[];
	readonly hasBehavioralEdit: boolean;
	readonly storyboard: ConsoleStoryboard | null;
	readonly storyboardLoading?: boolean;
	readonly baselineStoryboard?: ConsoleStoryboard | null | undefined;
	readonly mode?: "intent" | "regression";
}): SliceProof {
	if (opts.storyboardLoading) {
		return {
			verdict: "loading",
			witnesses: [],
			newOrChangedCount: 0,
			failingCount: 0,
			gapNote: null,
		};
	}
	if (!opts.storyboard) {
		return {
			verdict: "no_storyboards",
			witnesses: [],
			newOrChangedCount: 0,
			failingCount: 0,
			gapNote: "No storyboards recorded for this build.",
		};
	}

	const witnesses = opts.storyboard.scenarios
		.map((sc) =>
			witnessScenarioForChanges(
				sc,
				opts.endpointAddresses,
				opts.changes,
				opts.baselineStoryboard,
			),
		)
		.filter((w): w is ScenarioWitness => w !== null)
		.sort((a, b) => {
			if (a.scenario.status !== b.scenario.status) {
				return a.scenario.status === "failed" ? -1 : 1;
			}
			const aFresh = a.diffState !== "unchanged" ? 0 : 1;
			const bFresh = b.diffState !== "unchanged" ? 0 : 1;
			if (aFresh !== bFresh) return aFresh - bFresh;
			return b.witnessTags.length - a.witnessTags.length;
		});

	const failingCount = witnesses.filter(
		(w) => w.scenario.status === "failed",
	).length;
	const newOrChangedCount = witnesses.filter(
		(w) => w.diffState !== "unchanged",
	).length;

	if (failingCount > 0) {
		return {
			verdict: "failing",
			witnesses,
			newOrChangedCount,
			failingCount,
			gapNote: `${failingCount} witnessing scenario${failingCount === 1 ? "" : "s"} failed.`,
		};
	}

	const changedRepoMethods = opts.changes
		.filter(
			(c) => c.category === "infrastructure" && c.field?.startsWith("method:"),
		)
		.map(
			(c) =>
				`${cleanTargetName(c.target)}.${c.field?.slice("method:".length) ?? ""}`,
		);
	const missingRepoMethod = changedRepoMethods.find(
		(rm) => !witnesses.some((w) => w.witnessTags.includes(rm)),
	);

	if (witnesses.length === 0) {
		return {
			verdict: "unproven",
			witnesses,
			newOrChangedCount: 0,
			failingCount: 0,
			gapNote: `No recorded scenario exercises ${opts.endpointAddresses.join(", ") || "this change"}.`,
		};
	}

	if (missingRepoMethod) {
		return {
			verdict: "unproven",
			witnesses,
			newOrChangedCount,
			failingCount: 0,
			gapNote: `Scenarios ran, but none hit the modified repository method ${missingRepoMethod}.`,
		};
	}

	if (
		(opts.mode ?? "intent") === "intent" &&
		opts.hasBehavioralEdit &&
		opts.baselineStoryboard &&
		newOrChangedCount === 0
	) {
		return {
			verdict: "regression_only",
			witnesses,
			newOrChangedCount: 0,
			failingCount: 0,
			gapNote: `Behavior changed, but all ${witnesses.length} witnessing scenario${witnesses.length === 1 ? "" : "s"} are unchanged from baseline — verify whether a new test is needed.`,
		};
	}

	return {
		verdict: "proven",
		witnesses,
		newOrChangedCount,
		failingCount: 0,
		gapNote: null,
	};
}

/** Build a readable 1-line downstream causal chain (e.g. `outbox: shop.announceOrder → Port: Notifications`). */
export function buildDownstreamChain(
	model: ConsoleDomainModel,
	startEndpoint: string,
): readonly string[] {
	const epMap = new Map(
		model.modules.flatMap((m) => m.endpoints.map((ep) => [ep.address, ep])),
	);
	const visited = new Set<string>([startEndpoint]);
	const queue = [startEndpoint];
	const hops: string[] = [];
	while (queue.length > 0) {
		const cur = queue.shift();
		if (!cur) break;
		const ep = epMap.get(cur);
		if (!ep) continue;
		for (const enq of ep.observedFlows?.enqueues ?? []) {
			if (!visited.has(enq)) {
				visited.add(enq);
				hops.push(`outbox: ${enq}`);
				queue.push(enq);
			}
		}
		for (const callee of ep.observedFlows?.calls ?? []) {
			if (!visited.has(callee)) {
				visited.add(callee);
				hops.push(`calls: ${callee}`);
				queue.push(callee);
			}
		}
		for (const port of ep.observedFlows?.ports ?? []) {
			const label = `port: ${port}`;
			if (!hops.includes(label)) hops.push(label);
		}
	}
	return hops;
}

export type CallerProofItem = {
	readonly address: string;
	readonly relationship: "calls" | "enqueues" | "uses" | "transitive";
	readonly editedInUnitId?: string | undefined;
	readonly editedInStep?: number | undefined;
	readonly proof: SliceProof;
};

export type ReviewUnit = {
	readonly id: string;
	readonly stepNumber: number;
	readonly kind: "foundation" | "shared" | "dependency" | "use_case";
	readonly typeLabel: string;
	readonly title: string;
	readonly subtitle?: string | undefined;
	readonly primaryLayer: LayerId;
	readonly endpointAddress?: string | undefined;
	readonly changes: readonly DiffChange[];
	readonly dependsOn: readonly {
		readonly id: string;
		readonly stepNumber: number;
		readonly title: string;
	}[];
	readonly impactedCallers: readonly CallerProofItem[];
	readonly ownProof?: SliceProof | undefined;
	readonly verdict: ProofVerdict;
	readonly statusLabel?: string | undefined;
	readonly verdictDetail: string;
	readonly hasBehavioralEdit: boolean;
	readonly hasDomainRuleEdit: boolean;
	readonly hasRepoEdit: boolean;
	readonly hasMigrationEdit: boolean;
	readonly addedMigrations: readonly string[];
	readonly appliedMigrationsOnPreview: readonly string[];
	readonly downstreamChain: readonly string[];
};

const LAYER_ORDER: Record<LayerId, number> = {
	domain: 0,
	application: 1,
	boundaries: 2,
	infrastructure: 3,
};

const KIND_ORDER: Record<ReviewUnit["kind"], number> = {
	foundation: 0,
	shared: 1,
	dependency: 2,
	use_case: 3,
};

const UNIT_LAYER_SORT: Record<LayerId, number> = {
	domain: 0,
	boundaries: 1,
	infrastructure: 2,
	application: 3,
};

export function layerOfChange(change: DiffChange): LayerId | "verification" {
	if (change.layer) return change.layer;
	if (change.category === "domain") return "domain";
	if (change.category === "port" || change.category === "module")
		return "boundaries";
	if (change.category === "behavior_test") return "verification";
	if (change.category === "infrastructure" || change.field === "http")
		return "infrastructure";
	return "application";
}

function resolveChangeCallers(
	change: DiffChange,
	model: ConsoleDomainModel,
): readonly string[] {
	if (change.usedBy && change.usedBy.length > 0) {
		return [...new Set(change.usedBy)].sort();
	}
	const name = cleanTargetName(change.target);
	const method = change.field?.startsWith("method:")
		? change.field.slice("method:".length)
		: undefined;
	const found = new Set<string>();
	for (const mod of model.modules) {
		for (const ep of mod.endpoints) {
			if (
				change.category === "domain" &&
				ep.observedFlows?.domainSymbols?.includes(name)
			) {
				found.add(ep.address);
			}
			if (
				change.category === "port" &&
				ep.observedFlows?.ports?.includes(name)
			) {
				found.add(ep.address);
			}
			if (change.category === "infrastructure") {
				if (
					method &&
					ep.observedFlows?.repositoryMethods?.includes(`${name}.${method}`)
				) {
					found.add(ep.address);
				} else if (
					!method &&
					(ep.observedFlows?.repositories?.includes(name) ||
						ep.observedFlows?.readers?.includes(name) ||
						(ep.observedFlows?.unitOfWork ?? []).some((u) =>
							u.repositories.includes(name),
						))
				) {
					found.add(ep.address);
				}
			}
		}
	}
	return [...found].sort();
}

function extractAddedMigrations(changes: readonly DiffChange[]): string[] {
	const names: string[] = [];
	for (const c of changes) {
		if (c.field !== "migrations") continue;
		if (c.after) {
			for (const m of c.after.matchAll(/^--\s+([^\s]+\.sql)/gmu)) {
				if (m[1]) names.push(m[1]);
			}
		}
		if (names.length === 0) {
			for (const m of c.summary.matchAll(/([0-9]+_[A-Za-z0-9_.-]+\.sql)/gu)) {
				if (m[1]) names.push(m[1]);
			}
		}
	}
	return [...new Set(names)];
}

/**
 * Build a topological, dependency-flow review queue where:
 * 1. Every changed artifact is reviewed ONCE (never duplicated across callers).
 * 2. Foundations / shared dependencies come BEFORE the use cases that depend on them.
 * 3. A dependency is inlined into a use case ONLY when it has 1 caller AND that caller
 *    is itself edited in the PR; otherwise it stands as its own step with a per-caller
 *    Impact & Proof checklist.
 */
export function buildDependencyReviewQueue(opts: {
	readonly model: ConsoleDomainModel;
	readonly diff: ConsoleDomainDiff | null;
	readonly storyboard: ConsoleStoryboard | null;
	readonly storyboardLoading?: boolean;
	readonly baselineStoryboard?: ConsoleStoryboard | null | undefined;
	readonly appliedMigrations?: readonly AppliedMigrationSummary[];
	readonly sharedDatabaseNames?: ReadonlySet<string> | undefined;
}): readonly ReviewUnit[] {
	const {
		model,
		diff,
		storyboard,
		storyboardLoading = false,
		baselineStoryboard,
		appliedMigrations = [],
		sharedDatabaseNames,
	} = opts;
	if (!diff) return [];

	const changes = diff.changes.filter(
		(c) => layerOfChange(c) !== "verification",
	);
	if (changes.length === 0) return [];

	const endpointByAddr = new Map(
		model.modules.flatMap((m) =>
			m.endpoints.map((ep) => [ep.address, { ...ep, moduleName: m.name }]),
		),
	);
	const infraByKey = new Map(
		(model.infrastructure ?? []).map((item) => [
			`${item.kind}:${item.name}`,
			item,
		]),
	);

	// Reverse endpoint graph: callee -> callers (calls / enqueues).
	const callersOfEndpoint = new Map<
		string,
		{ readonly address: string; readonly relationship: "calls" | "enqueues" }[]
	>();
	const addEndpointCaller = (
		callee: string,
		caller: string,
		relationship: "calls" | "enqueues",
	) => {
		if (callee === caller) return;
		const list = callersOfEndpoint.get(callee) ?? [];
		if (
			!list.some((x) => x.address === caller && x.relationship === relationship)
		) {
			list.push({ address: caller, relationship });
			callersOfEndpoint.set(callee, list);
		}
	};
	for (const mod of model.modules) {
		for (const ep of mod.endpoints) {
			for (const callee of ep.observedFlows?.calls ?? []) {
				addEndpointCaller(callee, ep.address, "calls");
			}
			for (const enq of ep.observedFlows?.enqueues ?? []) {
				addEndpointCaller(enq, ep.address, "enqueues");
			}
		}
	}

	const directEndpoints = new Set(
		changes.filter((c) => c.category === "endpoint").map((c) => c.target),
	);

	type DraftUnit = {
		readonly id: string;
		kind: ReviewUnit["kind"];
		readonly typeLabel: string;
		readonly title: string;
		readonly subtitle?: string | undefined;
		readonly endpointAddress?: string | undefined;
		readonly databaseName?: string | undefined;
		readonly moduleHint?: string | undefined;
		readonly directCallers: Set<string>;
		readonly changes: DiffChange[];
	};

	const drafts = new Map<string, DraftUnit>();
	const getOrCreateEndpointDraft = (addr: string): DraftUnit => {
		const id = `ep:${addr}`;
		const existing = drafts.get(id);
		if (existing) return existing;
		const ep = endpointByAddr.get(addr);
		const typeLabel = ep?.background && !ep.http ? "Job" : "Endpoint";
		const subtitle = ep?.http ? `${ep.http.method} ${ep.http.path}` : undefined;
		const created: DraftUnit = {
			id,
			kind: "use_case",
			typeLabel,
			title: addr,
			subtitle,
			endpointAddress: addr,
			moduleHint: ep?.moduleName,
			directCallers: new Set(),
			changes: [],
		};
		drafts.set(id, created);
		return created;
	};

	for (const change of changes) {
		if (change.category === "endpoint") {
			getOrCreateEndpointDraft(change.target).changes.push(change);
			continue;
		}
		const callers = resolveChangeCallers(change, model);
		// Strictly private helper / repo method / port used ONLY by one edited use case → inline!
		if (callers.length === 1 && callers[0] && directEndpoints.has(callers[0])) {
			getOrCreateEndpointDraft(callers[0]).changes.push(change);
			continue;
		}
		const method =
			change.category === "infrastructure" &&
			change.field?.startsWith("method:")
				? change.field.slice("method:".length)
				: undefined;
		const id = method
			? `dep:${change.target}.${method}`
			: `dep:${change.target}`;
		const title = method
			? `${cleanTargetName(change.target)}.${method}`
			: cleanTargetName(change.target);
		const infra = infraByKey.get(change.target);
		const isDb = change.target.startsWith("database:");
		const kind: ReviewUnit["kind"] =
			callers.length > 1
				? "shared"
				: callers.length === 1
					? "dependency"
					: "foundation";
		const typeLabel = isDb
			? "Database"
			: change.category === "domain"
				? "Domain rule"
				: change.category === "port"
					? "Port"
					: change.category === "module"
						? "Module"
						: change.target.startsWith("reader:")
							? "Reader"
							: "Repository";
		const existing = drafts.get(id);
		if (existing) {
			existing.changes.push(change);
			for (const c of callers) existing.directCallers.add(c);
			if (existing.directCallers.size > 1) existing.kind = "shared";
			else if (
				existing.directCallers.size === 1 &&
				existing.kind === "foundation"
			)
				existing.kind = "dependency";
		} else {
			drafts.set(id, {
				id,
				kind,
				typeLabel,
				title,
				...(isDb ? { databaseName: cleanTargetName(change.target) } : {}),
				...(infra?.module ? { moduleHint: infra.module } : {}),
				directCallers: new Set(callers),
				changes: [change],
			});
		}
	}

	// Build directed dependency edges `prereqId -> dependentId` (review prereq first).
	const prereqsByUnit = new Map<string, Set<string>>();
	const dependentsByUnit = new Map<string, Set<string>>();
	for (const id of drafts.keys()) {
		prereqsByUnit.set(id, new Set());
		dependentsByUnit.set(id, new Set());
	}
	const addEdge = (prereqId: string, depId: string) => {
		if (prereqId === depId) return;
		if (!drafts.has(prereqId) || !drafts.has(depId)) return;
		prereqsByUnit.get(depId)?.add(prereqId);
		dependentsByUnit.get(prereqId)?.add(depId);
	};

	for (const unit of drafts.values()) {
		if (unit.kind !== "use_case") {
			// Any edited caller endpoint depends on this shared/foundation unit.
			for (const callerAddr of unit.directCallers) {
				addEdge(unit.id, `ep:${callerAddr}`);
			}
			// Database migrations come before edited endpoints in the same module.
			if (unit.databaseName && unit.moduleHint) {
				for (const other of drafts.values()) {
					if (
						other.kind === "use_case" &&
						other.moduleHint === unit.moduleHint
					) {
						addEdge(unit.id, other.id);
					}
				}
			}
		} else if (unit.endpointAddress) {
			// If another edited endpoint calls or enqueues this endpoint, review this endpoint first!
			for (const caller of callersOfEndpoint.get(unit.endpointAddress) ?? []) {
				addEdge(unit.id, `ep:${caller.address}`);
			}
		}
	}

	const primaryLayerOf = (unit: DraftUnit): LayerId => {
		const layers = unit.changes
			.map((c) => layerOfChange(c))
			.filter((l): l is LayerId => l !== "verification");
		if (unit.kind === "use_case" && layers.includes("application"))
			return "application";
		return layers[0] ?? "application";
	};

	// Topological sort (Kahn's algorithm) with deterministic architectural tie-breaking.
	const inDegree = new Map<string, number>();
	for (const [id, prereqs] of prereqsByUnit) {
		inDegree.set(id, prereqs.size);
	}
	const compareDrafts = (a: DraftUnit, b: DraftUnit): number =>
		KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
		UNIT_LAYER_SORT[primaryLayerOf(a)] - UNIT_LAYER_SORT[primaryLayerOf(b)] ||
		a.title.localeCompare(b.title);

	const orderedDrafts: DraftUnit[] = [];
	const remaining = new Set(drafts.keys());
	while (remaining.size > 0) {
		const ready = [...remaining]
			.map((id) => drafts.get(id))
			.filter((u): u is DraftUnit => !!u && (inDegree.get(u.id) ?? 0) === 0)
			.sort(compareDrafts);
		const next =
			ready[0] ??
			[...remaining]
				.map((id) => drafts.get(id))
				.filter((u): u is DraftUnit => !!u)
				.sort(compareDrafts)[0];
		if (!next) break;
		orderedDrafts.push(next);
		remaining.delete(next.id);
		for (const depId of dependentsByUnit.get(next.id) ?? []) {
			inDegree.set(depId, Math.max(0, (inDegree.get(depId) ?? 1) - 1));
		}
	}

	const stepById = new Map<string, number>();
	const titleById = new Map<string, string>();
	orderedDrafts.forEach((u, i) => {
		stepById.set(u.id, i + 1);
		titleById.set(u.id, u.title);
	});

	const sortInsideOut = (list: DiffChange[]) =>
		[...list].sort((a, b) => {
			const la = layerOfChange(a);
			const lb = layerOfChange(b);
			const oa = la === "verification" ? 9 : LAYER_ORDER[la];
			const ob = lb === "verification" ? 9 : LAYER_ORDER[lb];
			if (oa !== ob) return oa - ob;
			if (a.risk === "docs" && b.risk !== "docs") return 1;
			if (b.risk === "docs" && a.risk !== "docs") return -1;
			return 0;
		});

	const verdictRank: Record<ProofVerdict, number> = {
		failing: 0,
		unproven: 1,
		regression_only: 2,
		no_storyboards: 3,
		loading: 4,
		proven: 5,
	};

	return orderedDrafts.map((draft, idx): ReviewUnit => {
		const sortedChanges = sortInsideOut(draft.changes);
		const hasBehavioralEdit = sortedChanges.some((c) => c.risk !== "docs");
		const hasDomainRuleEdit = sortedChanges.some(
			(c) => c.category === "domain",
		);
		const hasRepoEdit = sortedChanges.some(
			(c) =>
				c.category === "infrastructure" &&
				(c.target.startsWith("repository:") || c.target.startsWith("reader:")),
		);
		const hasMigrationEdit = sortedChanges.some(
			(c) => c.field === "migrations",
		);
		const addedMigrations = extractAddedMigrations(sortedChanges);
		const appliedForDb = draft.databaseName
			? (appliedMigrations.find((db) => db.name === draft.databaseName)
					?.applied ?? [])
			: [];
		const appliedMigrationsOnPreview = addedMigrations.filter((m) =>
			appliedForDb.includes(m),
		);

		const dependsOn = [...(prereqsByUnit.get(draft.id) ?? [])]
			.map((pid) => ({
				id: pid,
				stepNumber: stepById.get(pid) ?? 0,
				title: titleById.get(pid) ?? pid,
			}))
			.sort((a, b) => a.stepNumber - b.stepNumber);

		if (draft.kind === "use_case" && draft.endpointAddress) {
			const addr = draft.endpointAddress;
			const ownProof = computeSliceProof({
				endpointAddresses: [addr],
				changes: sortedChanges,
				hasBehavioralEdit,
				storyboard,
				storyboardLoading,
				baselineStoryboard,
				mode: "intent",
			});

			// Gather direct + transitive callers of this endpoint (e.g., reports.salesSummary calling shop.listOrders).
			const callerMap = new Map<string, "calls" | "enqueues" | "transitive">();
			const queue: { addr: string; direct: boolean }[] = [
				{ addr, direct: true },
			];
			const seen = new Set<string>([addr]);
			while (queue.length > 0) {
				const item = queue.shift();
				if (!item) break;
				for (const caller of callersOfEndpoint.get(item.addr) ?? []) {
					if (seen.has(caller.address)) continue;
					seen.add(caller.address);
					callerMap.set(
						caller.address,
						item.direct ? caller.relationship : "transitive",
					);
					// Only walk transitively through unedited callers; edited callers check their own downstream callers in their step.
					if (!directEndpoints.has(caller.address)) {
						queue.push({ addr: caller.address, direct: false });
					}
				}
			}

			const unitHasBreaking = sortedChanges.some((c) => c.risk === "breaking");
			const impactedCallers: CallerProofItem[] = [...callerMap.entries()]
				.map(([callerAddr, relationship]): CallerProofItem => {
					const editedUnitId = drafts.has(`ep:${callerAddr}`)
						? `ep:${callerAddr}`
						: undefined;
					const editedStep = editedUnitId
						? stepById.get(editedUnitId)
						: undefined;
					const editedChanges = editedUnitId
						? (drafts.get(editedUnitId)?.changes ?? [])
						: [];
					const proof = computeSliceProof({
						endpointAddresses: [callerAddr],
						changes: editedUnitId ? editedChanges : [],
						hasBehavioralEdit: !!editedUnitId || unitHasBreaking,
						storyboard,
						storyboardLoading,
						baselineStoryboard,
						mode: editedUnitId || unitHasBreaking ? "intent" : "regression",
					});
					return {
						address: callerAddr,
						relationship,
						...(editedUnitId ? { editedInUnitId: editedUnitId } : {}),
						...(editedStep ? { editedInStep: editedStep } : {}),
						proof,
					};
				})
				.sort(
					(a, b) =>
						verdictRank[a.proof.verdict] - verdictRank[b.proof.verdict] ||
						Number(!!a.editedInUnitId) - Number(!!b.editedInUnitId) ||
						a.address.localeCompare(b.address),
				);

			const uneditedCallers = impactedCallers.filter((c) => !c.editedInUnitId);
			const uneditedFailing = uneditedCallers.filter(
				(c) => c.proof.verdict === "failing",
			).length;
			const uneditedUnproven = uneditedCallers.filter(
				(c) => c.proof.verdict === "unproven",
			).length;

			let verdict: ProofVerdict = ownProof.verdict;
			let verdictDetail =
				ownProof.witnesses.length > 0
					? `${ownProof.witnesses.length} test${ownProof.witnesses.length === 1 ? "" : "s"}${ownProof.newOrChangedCount > 0 ? ` (${ownProof.newOrChangedCount} new)` : baselineStoryboard ? " (baseline only)" : ""}`
					: "No tests";

			if (uneditedFailing > 0) {
				verdict = "failing";
				verdictDetail = `${uneditedFailing} failing caller${uneditedFailing === 1 ? "" : "s"}`;
			} else if (
				(verdict === "proven" || verdict === "regression_only") &&
				uneditedUnproven > 0
			) {
				verdict = "unproven";
				verdictDetail = `${uneditedUnproven} untested caller${uneditedUnproven === 1 ? "" : "s"}`;
			} else if (verdict === "failing") {
				verdictDetail = `${ownProof.failingCount} failing test${ownProof.failingCount === 1 ? "" : "s"}`;
			}

			return {
				id: draft.id,
				stepNumber: idx + 1,
				kind: "use_case",
				typeLabel: draft.typeLabel,
				title: draft.title,
				...(draft.subtitle ? { subtitle: draft.subtitle } : {}),
				primaryLayer: primaryLayerOf(draft),
				endpointAddress: addr,
				changes: sortedChanges,
				dependsOn,
				impactedCallers,
				ownProof,
				verdict,
				verdictDetail,
				hasBehavioralEdit,
				hasDomainRuleEdit,
				hasRepoEdit,
				hasMigrationEdit,
				addedMigrations,
				appliedMigrationsOnPreview,
				downstreamChain: buildDownstreamChain(model, addr),
			};
		}

		// Shared dependency, single-caller unedited dependency, or standalone foundation (e.g. DB migration).
		const callerAddrs = [...draft.directCallers].sort();
		if (callerAddrs.length > 0) {
			const impactedCallers: CallerProofItem[] = callerAddrs
				.map((callerAddr): CallerProofItem => {
					const editedUnitId = drafts.has(`ep:${callerAddr}`)
						? `ep:${callerAddr}`
						: undefined;
					const editedStep = editedUnitId
						? stepById.get(editedUnitId)
						: undefined;
					const proof = computeSliceProof({
						endpointAddresses: [callerAddr],
						changes: sortedChanges,
						hasBehavioralEdit,
						storyboard,
						storyboardLoading,
						baselineStoryboard,
						mode: "regression",
					});
					return {
						address: callerAddr,
						relationship: "uses",
						...(editedUnitId ? { editedInUnitId: editedUnitId } : {}),
						...(editedStep ? { editedInStep: editedStep } : {}),
						proof,
					};
				})
				.sort(
					(a, b) =>
						verdictRank[a.proof.verdict] - verdictRank[b.proof.verdict] ||
						Number(!!a.editedInUnitId) - Number(!!b.editedInUnitId) ||
						a.address.localeCompare(b.address),
				);

			const failingCallers = impactedCallers.filter(
				(c) => c.proof.verdict === "failing",
			).length;
			const unprovenCallers = impactedCallers.filter(
				(c) => c.proof.verdict === "unproven",
			).length;
			const totalNewOrChanged = impactedCallers.reduce(
				(n, c) => n + c.proof.newOrChangedCount,
				0,
			);
			const baselineOnlyCallers = impactedCallers.filter(
				(c) => c.proof.verdict === "proven" && c.proof.newOrChangedCount === 0,
			).length;

			let verdict: ProofVerdict;
			let verdictDetail: string;
			if (storyboardLoading) {
				verdict = "loading";
				verdictDetail = "Loading…";
			} else if (!storyboard) {
				verdict = "no_storyboards";
				verdictDetail = "No traces";
			} else if (failingCallers > 0) {
				verdict = "failing";
				verdictDetail = `${impactedCallers.length} caller${impactedCallers.length === 1 ? "" : "s"} · ${failingCallers} failing`;
			} else if (unprovenCallers > 0) {
				verdict = "unproven";
				verdictDetail = `${impactedCallers.length} caller${impactedCallers.length === 1 ? "" : "s"} · ${unprovenCallers} untested`;
			} else if (
				hasBehavioralEdit &&
				baselineStoryboard &&
				(totalNewOrChanged === 0 || baselineOnlyCallers > 0)
			) {
				verdict = "regression_only";
				verdictDetail =
					totalNewOrChanged === 0
						? impactedCallers.length === 1
							? "1 caller · baseline tests only"
							: `${impactedCallers.length} callers · baseline tests only`
						: `${baselineOnlyCallers}/${impactedCallers.length} caller${baselineOnlyCallers === 1 ? "" : "s"} baseline only`;
			} else {
				verdict = "proven";
				verdictDetail = `${impactedCallers.length}/${impactedCallers.length} caller${impactedCallers.length === 1 ? "" : "s"} covered`;
			}

			return {
				id: draft.id,
				stepNumber: idx + 1,
				kind: draft.kind,
				typeLabel: draft.typeLabel,
				title: draft.title,
				...(draft.subtitle ? { subtitle: draft.subtitle } : {}),
				primaryLayer: primaryLayerOf(draft),
				changes: sortedChanges,
				dependsOn,
				impactedCallers,
				verdict,
				verdictDetail,
				hasBehavioralEdit,
				hasDomainRuleEdit,
				hasRepoEdit,
				hasMigrationEdit,
				addedMigrations,
				appliedMigrationsOnPreview,
				downstreamChain: [],
			};
		}

		// Standalone foundation (e.g. database migration or newly added database/module).
		const isAddedDb =
			!!draft.databaseName &&
			sortedChanges.some(
				(c) => c.kind === "added" && c.target.startsWith("database:"),
			);
		const isSharedDb =
			!!draft.databaseName && !!sharedDatabaseNames?.has(draft.databaseName);
		const allMigsApplied =
			addedMigrations.length > 0 &&
			addedMigrations.every((m) => appliedMigrationsOnPreview.includes(m));
		let verdict: ProofVerdict = "proven";
		let statusLabel: string | undefined;
		let verdictDetail = "Type-checked";

		if (hasMigrationEdit) {
			if (isSharedDb && allMigsApplied) {
				verdict = "failing";
				statusLabel = "Applied to shared prod DB";
				verdictDetail = `${appliedMigrationsOnPreview.join(", ")} already ran on shared production DB`;
			} else if (allMigsApplied) {
				verdict = "proven";
				verdictDetail = `Applied: ${appliedMigrationsOnPreview.join(", ")}`;
			} else {
				verdict = "unproven";
				statusLabel = isAddedDb ? "Not provisioned" : "Pending";
				verdictDetail = isAddedDb
					? "Not provisioned on preview"
					: "Not applied on preview";
			}
		} else if (isAddedDb) {
			if (appliedForDb.length > 0) {
				verdict = "proven";
				verdictDetail = `Provisioned · applied ${appliedForDb.join(", ")}`;
			} else {
				verdict = "unproven";
				statusLabel = "Not provisioned";
				verdictDetail = "Not provisioned on preview";
			}
		}

		return {
			id: draft.id,
			stepNumber: idx + 1,
			kind: "foundation",
			typeLabel: draft.typeLabel,
			title: draft.title,
			...(draft.subtitle ? { subtitle: draft.subtitle } : {}),
			primaryLayer: primaryLayerOf(draft),
			changes: sortedChanges,
			dependsOn,
			impactedCallers: [],
			verdict,
			...(statusLabel ? { statusLabel } : {}),
			verdictDetail,
			hasBehavioralEdit,
			hasDomainRuleEdit,
			hasRepoEdit,
			hasMigrationEdit,
			addedMigrations,
			appliedMigrationsOnPreview,
			downstreamChain: [],
		};
	});
}
