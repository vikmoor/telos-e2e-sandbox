import { port } from "telos/port";

export type AppRegistration = {
	readonly id: number;
	readonly slug: string;
	readonly htmlUrl: string;
	readonly clientId: string;
	readonly clientSecret: string;
	readonly webhookSecret: string;
	readonly pem: string;
	readonly owner: string;
};

/** What the console asks GitHub for: to finish creating its App, to act as an installation, and to fetch and annotate pull requests. */
export type InstalledRepository = {
	readonly fullName: string;
	readonly defaultBranch: string;
	readonly private: boolean;
};

export type PullRequestFile = {
	readonly filename: string;
	readonly status: "added" | "modified" | "removed" | "renamed";
	readonly additions: number;
	readonly deletions: number;
};

export type PullRequest = {
	readonly number: number;
	readonly title: string;
	readonly url: string;
	readonly state: "open" | "closed";
	readonly draft: boolean;
	readonly sha: string;
	readonly branch: string;
	readonly base: string;
	readonly fork: boolean;
};
export interface GitHubApi {
	pullRequests(
		token: string,
		repository: string,
	): Promise<readonly PullRequest[]>;
	pullRequest(
		token: string,
		repository: string,
		number: number,
	): Promise<PullRequest>;
	pullRequestFiles?(
		token: string,
		repository: string,
		number: number,
	): Promise<readonly PullRequestFile[]>;
	mergePullRequest(
		token: string,
		repository: string,
		number: number,
		sha: string,
	): Promise<{ readonly merged: boolean; readonly message: string }>;
	protectBranch(
		token: string,
		repository: string,
		branch: string,
		appId: number,
		checks: readonly string[],
	): Promise<void>;
	/** Installations accessible to a signed-in user via their GitHub OAuth token (anti-hijack check). */
	userInstallations?(
		userAccessToken: string,
	): Promise<readonly { readonly id: number; readonly account: string }[]>;
	/** The repositories an installation grants access to. */
	installationRepositories(
		token: string,
	): Promise<readonly InstalledRepository[]>;
	/** Directories in the repository's branch that hold a telos.app.ts, repo-relative, "." for the root. */
	telosDirectories(
		token: string,
		repository: string,
		branch: string,
	): Promise<readonly string[]>;
	/** Trade the manifest-flow code for the App GitHub created. */
	convertManifest(code: string): Promise<AppRegistration>;
	/** A short-lived token for one installation of the App. */
	installationToken(
		app: { readonly id: number; readonly pem: string },
		installationId: number,
	): Promise<string>;
	/** A presigned-style URL for the repository's tarball at a commit, fetchable without auth for a few minutes. */
	archiveUrl(token: string, repository: string, sha: string): Promise<string>;
	/** Create or update the one comment this console keeps on a pull request. */
	upsertComment(
		token: string,
		repository: string,
		number: number,
		marker: string,
		body: string,
	): Promise<void>;
	/** A file's text at a ref, or undefined when it does not exist. */
	fileContent(
		token: string,
		repository: string,
		ref: string,
		path: string,
	): Promise<string | undefined>;
	/** The commit a branch points at. */
	branchHead(
		token: string,
		repository: string,
		branch: string,
	): Promise<string>;
	/** Put a check on a commit, the way a preview with no pull request reports its URL. */
	createCheckRun(
		token: string,
		repository: string,
		check: CheckRun,
	): Promise<void>;
}

export type CheckRun = {
	readonly sha: string;
	readonly name: string;
	readonly conclusion?: "success" | "failure" | "neutral";
	readonly status?: "queued" | "in_progress" | "completed";
	readonly title: string;
	readonly summary: string;
	/** Where the check's "Details" link goes. */
	readonly detailsUrl?: string;
};

export const github = port<GitHubApi>("GitHub", {
	default: async () => new (await import("./github.http.ts")).HttpGitHub(),
	local: async () =>
		process.env.TELOS_CONSOLE_DEMO === "1" && !process.env.TELOS_CONSOLE_HOST
			? (await import("../host/demo.ts")).demoGitHub()
			: new (await import("./github.http.ts")).HttpGitHub(),
	test: async () => new (await import("./github.fake.ts")).FakeGitHub(),
});
