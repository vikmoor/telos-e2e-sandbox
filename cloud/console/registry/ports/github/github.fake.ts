import type {
	AppRegistration,
	CheckRun,
	GitHubApi,
	InstalledRepository,
	PullRequest,
	PullRequestFile,
} from "./github.port.ts";

export class FakeGitHub implements GitHubApi {
	pulls: Record<string, PullRequest[]> = {};
	pullFiles: Record<string, PullRequestFile[]> = {};
	protections: {
		repository: string;
		branch: string;
		appId: number;
		checks: readonly string[];
	}[] = [];
	merges: { repository: string; number: number; sha: string }[] = [];
	heads: Record<string, string> = {};
	async pullRequests(
		_token: string,
		repository: string,
	): Promise<readonly PullRequest[]> {
		return (this.pulls[repository] ?? []).filter((p) => p.state === "open");
	}
	async pullRequest(
		_token: string,
		repository: string,
		number: number,
	): Promise<PullRequest> {
		const found = (this.pulls[repository] ?? []).find(
			(p) => p.number === number,
		);
		if (!found) throw new Error("Pull request not found");
		return found;
	}
	async pullRequestFiles(
		_token: string,
		repository: string,
		number: number,
	): Promise<readonly PullRequestFile[]> {
		return this.pullFiles[`${repository}#${number}`] ?? [];
	}
	async mergePullRequest(
		_token: string,
		repository: string,
		number: number,
		sha: string,
	) {
		this.merges.push({ repository, number, sha });
		return { merged: true, message: "Merged" };
	}
	async protectBranch(
		_token: string,
		repository: string,
		branch: string,
		appId: number,
		checks: readonly string[],
	) {
		this.protections.push({ repository, branch, appId, checks });
	}

	userInstallationIds: { readonly id: number; readonly account: string }[] = [];
	async userInstallations(): Promise<
		readonly { readonly id: number; readonly account: string }[]
	> {
		return this.userInstallationIds;
	}
	repositories: InstalledRepository[] = [
		{ fullName: "acme/shop", defaultBranch: "main", private: true },
		{ fullName: "acme/site", defaultBranch: "trunk", private: false },
	];
	directories: Record<string, string[]> = {
		"acme/shop": [".", "examples/shop"],
		"acme/site": [],
	};

	async installationRepositories(): Promise<readonly InstalledRepository[]> {
		return this.repositories;
	}

	async telosDirectories(
		_token: string,
		repository: string,
	): Promise<readonly string[]> {
		return this.directories[repository] ?? [];
	}

	/** File contents by "repository:ref:path". */
	files: Record<string, string> = {
		"acme/shop:main:examples/shop/telos.app.ts":
			'export default defineApplication({ name: "shop", modules: [] });',
	};
	async fileContent(
		_token: string,
		repository: string,
		ref: string,
		path: string,
	): Promise<string | undefined> {
		return this.files[`${repository}:${ref}:${path}`];
	}
	async branchHead(
		_token: string,
		repository: string,
		branch: string,
	): Promise<string> {
		return this.heads[`${repository}:${branch}`] ?? `head-of-${branch}`;
	}
	comments: { repository: string; number: number; body: string }[] = [];
	checks: { repository: string; check: CheckRun }[] = [];
	tokens = 0;
	/** While set, asking for an installation token fails with this. */
	tokenFailure: string | undefined = undefined;
	/** While set, asking for a commit's archive fails with this. */
	archiveFailure: string | undefined = undefined;

	async createCheckRun(
		_token: string,
		repository: string,
		check: CheckRun,
	): Promise<void> {
		this.checks.push({ repository, check });
	}

	async convertManifest(code: string): Promise<AppRegistration> {
		if (code !== "good-code")
			throw new Error("GitHub refused the manifest code");
		return {
			id: 4242,
			slug: "telos-acme",
			htmlUrl: "https://github.com/apps/telos-acme",
			clientId: "Iv1.client",
			clientSecret: "client-secret",
			webhookSecret: "hook-secret",
			pem: "-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----",
			owner: "acme",
		};
	}

	async installationToken(): Promise<string> {
		if (this.tokenFailure) throw new Error(this.tokenFailure);
		this.tokens++;
		return `ghs_token_${this.tokens}`;
	}

	async archiveUrl(
		_token: string,
		repository: string,
		sha: string,
	): Promise<string> {
		if (this.archiveFailure) throw new Error(this.archiveFailure);
		return `https://codeload.github.com/${repository}/legacy.tar.gz/${sha}?token=x`;
	}

	async upsertComment(
		_token: string,
		repository: string,
		number: number,
		marker: string,
		body: string,
	): Promise<void> {
		const existing = this.comments.find(
			(c) =>
				c.repository === repository &&
				c.number === number &&
				c.body.startsWith(marker),
		);
		if (existing) existing.body = `${marker}\n${body}`;
		else this.comments.push({ repository, number, body: `${marker}\n${body}` });
	}
}
