/** The product's words for what the code calls providers, kinds, origins, and statuses. See docs/glossary.md. */

const RUNS_ON: Record<string, string> = {
	aws: "AWS",
	neon: "Neon",
	local: "This machine",
	external: "External database",
	cloudflare: "Cloudflare",
	route53: "Route 53",
	github: "GitHub",
	resend: "Resend",
};

/** "AWS", "Neon", or the provider's own name when unknown. */
export function runsOn(provider: string | undefined): string {
	if (!provider) return "";
	return provider
		.split("+")
		.map((part) => RUNS_ON[part] ?? part)
		.join(" + ");
}

export const KIND_WORD = {
	runtime: "Runtime",
	webApp: "Web app",
	database: "Database",
} as const;

const IMPLEMENTATION: Readonly<
	Record<string, Partial<Record<keyof typeof KIND_WORD, string>>>
> = {
	aws: {
		runtime: "AWS Lambda",
		database: "Amazon RDS · Postgres",
		webApp: "S3 + CloudFront",
	},
	neon: { database: "Neon Postgres" },
	local: {
		runtime: "Local process",
		database: "Local Postgres",
		webApp: "Local web server",
	},
	external: { database: "External Postgres" },
};

/** What a runtime, web app, or database is on a provider: "AWS Lambda", "Neon Postgres". */
export function implementation(
	provider: string,
	kind: keyof typeof KIND_WORD,
): string {
	return IMPLEMENTATION[provider]?.[kind] ?? (provider || "Not configured");
}

/** What created a deploy or a preview. */
export const ORIGIN_WORD: Record<string, string> = {
	pr: "Pull request",
	branch: "Branch push",
	manual: "Console",
	cli: "CLI",
};

export const ACTION_WORD = {
	deploy: "Deploy",
	destroy: "Remove",
	reap: "Clean up previews",
} as const;

export const STATUS_TONE = {
	queued: "warn",
	running: "accent",
	succeeded: "ok",
	failed: "bad",
} as const;

/** Hours or days until (or since) an ISO time, as people say it. */
export function untilWords(iso: string): string {
	const ms = new Date(iso).getTime() - Date.now();
	const hours = Math.round(Math.abs(ms) / 3_600_000);
	const span = hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
	return ms < 0 ? `expired ${span} ago` : `expires in ${span}`;
}

/** A preview's title: its pull request, its branch, or its name. */
export function previewTitle(preview: {
	readonly name: string;
	readonly number?: number;
	readonly branch?: string;
}): string {
	return preview.number !== undefined
		? `PR #${preview.number}`
		: (preview.branch ?? preview.name);
}

/** A connection's secret name as the CLI and providers see it. */
export function connectionSecret(id: string): string {
	return `connection:${id}`;
}
