import { createSign } from "node:crypto";
import type {
	AppRegistration,
	CheckRun,
	GitHubApi,
	InstalledRepository,
	PullRequest,
	PullRequestFile,
} from "./github.port.ts";

const API = "https://api.github.com";

/** An App JWT: RS256 over {iat, exp, iss}, signed with the App's private key. */
export function appJwt(appId: number, pem: string, now = Date.now()): string {
	const encode = (value: object) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const iat = Math.floor(now / 1000) - 60;
	const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat, exp: iat + 600, iss: appId })}`;
	const signature = createSign("RSA-SHA256")
		.update(unsigned)
		.sign(pem)
		.toString("base64url");
	return `${unsigned}.${signature}`;
}

async function call<T>(
	path: string,
	init: RequestInit & { readonly token: string },
): Promise<T> {
	const response = await fetch(`${API}${path}`, {
		...init,
		headers: {
			accept: "application/vnd.github+json",
			"x-github-api-version": "2022-11-28",
			"user-agent": "telos-console",
			authorization: `Bearer ${init.token}`,
			...(init.body ? { "content-type": "application/json" } : {}),
			...init.headers,
		},
	});
	if (!response.ok)
		throw new Error(
			`GitHub ${init.method ?? "GET"} ${path} answered ${response.status}: ${(await response.text()).slice(0, 200)}`,
		);
	return response.status === 204
		? (undefined as T)
		: ((await response.json()) as T);
}

export class HttpGitHub implements GitHubApi {
	async userInstallations(
		userAccessToken: string,
	): Promise<readonly { readonly id: number; readonly account: string }[]> {
		const data = await call<{
			installations?: { id: number; account?: { login?: string } }[];
		}>("/user/installations?per_page=100", { token: userAccessToken });
		return (data.installations ?? []).map((inst) => ({
			id: inst.id,
			account: inst.account?.login ?? "github",
		}));
	}
	async pullRequests(
		token: string,
		repository: string,
	): Promise<readonly PullRequest[]> {
		const result: PullRequest[] = [];
		for (let page = 1; ; page++) {
			const pulls = await call<GitHubPull[]>(
				`/repos/${repository}/pulls?state=open&per_page=100&page=${page}`,
				{ token },
			);
			result.push(...pulls.map(pullView));
			if (pulls.length < 100) return result;
		}
	}
	async pullRequest(
		token: string,
		repository: string,
		number: number,
	): Promise<PullRequest> {
		return pullView(
			await call<GitHubPull>(`/repos/${repository}/pulls/${number}`, { token }),
		);
	}
	async pullRequestFiles(
		token: string,
		repository: string,
		number: number,
	): Promise<readonly PullRequestFile[]> {
		const files = await call<
			{
				readonly filename: string;
				readonly status: string;
				readonly additions: number;
				readonly deletions: number;
			}[]
		>(`/repos/${repository}/pulls/${number}/files?per_page=100`, { token });
		return files.map((f) => ({
			filename: f.filename,
			status:
				f.status === "added" || f.status === "removed" || f.status === "renamed"
					? f.status
					: "modified",
			additions: f.additions,
			deletions: f.deletions,
		}));
	}
	async mergePullRequest(
		token: string,
		repository: string,
		number: number,
		sha: string,
	): Promise<{ merged: boolean; message: string }> {
		return call(`/repos/${repository}/pulls/${number}/merge`, {
			token,
			method: "PUT",
			body: JSON.stringify({ sha, merge_method: "squash" }),
		});
	}
	async protectBranch(
		token: string,
		repository: string,
		branch: string,
		appId: number,
		checks: readonly string[],
	): Promise<void> {
		// A dedicated ruleset adds requirements without overwriting existing repository protections.
		const name = `Telos: ${branch}`;
		const rulesets = await call<{ id: number; name: string }[]>(
			`/repos/${repository}/rulesets?per_page=100&includes_parents=false`,
			{ token },
		);
		const existing = rulesets.find((rule) => rule.name === name);
		await call(
			`/repos/${repository}/rulesets${existing ? `/${existing.id}` : ""}`,
			{
				token,
				method: existing ? "PUT" : "POST",
				body: JSON.stringify({
					name,
					target: "branch",
					enforcement: "active",
					bypass_actors: [],
					conditions: {
						ref_name: { include: [`refs/heads/${branch}`], exclude: [] },
					},
					rules: [
						{ type: "deletion" },
						{ type: "non_fast_forward" },
						{
							type: "pull_request",
							parameters: {
								required_approving_review_count: 1,
								dismiss_stale_reviews_on_push: true,
								require_code_owner_review: false,
								require_last_push_approval: true,
								required_review_thread_resolution: true,
							},
						},
						{
							type: "required_status_checks",
							parameters: {
								strict_required_status_checks_policy: true,
								required_status_checks: checks.map((context) => ({
									context,
									integration_id: appId,
								})),
							},
						},
					],
				}),
			},
		);
	}

	async installationRepositories(
		token: string,
	): Promise<readonly InstalledRepository[]> {
		const out: InstalledRepository[] = [];
		for (let page = 1; ; page++) {
			const result = await call<{
				repositories: {
					full_name: string;
					default_branch: string;
					private: boolean;
				}[];
			}>(`/installation/repositories?per_page=100&page=${page}`, { token });
			for (const repo of result.repositories)
				out.push({
					fullName: repo.full_name,
					defaultBranch: repo.default_branch,
					private: repo.private,
				});
			if (result.repositories.length < 100) break;
		}
		return out.sort((a, b) => a.fullName.localeCompare(b.fullName));
	}

	async telosDirectories(
		token: string,
		repository: string,
		branch: string,
	): Promise<readonly string[]> {
		const tree = await call<{
			tree: { path: string; type: string }[];
			truncated: boolean;
		}>(
			`/repos/${repository}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
			{ token },
		);
		return tree.tree
			.filter(
				(entry) =>
					entry.type === "blob" &&
					entry.path.endsWith("telos.app.ts") &&
					!entry.path.includes("node_modules/"),
			)
			.map((entry) => entry.path.replace(/\/?telos\.app\.ts$/u, "") || ".")
			.sort();
	}

	async convertManifest(code: string): Promise<AppRegistration> {
		const response = await fetch(
			`${API}/app-manifests/${encodeURIComponent(code)}/conversions`,
			{
				method: "POST",
				headers: {
					accept: "application/vnd.github+json",
					"user-agent": "telos-console",
				},
			},
		);
		if (!response.ok)
			throw new Error(
				`GitHub refused the manifest code (${response.status}); start again from Settings`,
			);
		const app = (await response.json()) as {
			id: number;
			slug: string;
			html_url: string;
			client_id: string;
			client_secret: string;
			webhook_secret: string;
			pem: string;
			owner: { login: string };
		};
		return {
			id: app.id,
			slug: app.slug,
			htmlUrl: app.html_url,
			clientId: app.client_id,
			clientSecret: app.client_secret,
			webhookSecret: app.webhook_secret,
			pem: app.pem,
			owner: app.owner.login,
		};
	}

	async installationToken(
		app: { readonly id: number; readonly pem: string },
		installationId: number,
	): Promise<string> {
		const { token } = await call<{ token: string }>(
			`/app/installations/${installationId}/access_tokens`,
			{
				method: "POST",
				token: appJwt(app.id, app.pem),
			},
		);
		return token;
	}

	async archiveUrl(
		token: string,
		repository: string,
		sha: string,
	): Promise<string> {
		const response = await fetch(`${API}/repos/${repository}/tarball/${sha}`, {
			redirect: "manual",
			headers: {
				authorization: `Bearer ${token}`,
				"user-agent": "telos-console",
			},
		});
		const location = response.headers.get("location");
		if (!location)
			throw new Error(
				`GitHub gave no archive location for ${repository}@${sha} (${response.status})`,
			);
		return location;
	}

	async fileContent(
		token: string,
		repository: string,
		ref: string,
		path: string,
	): Promise<string | undefined> {
		const response = await fetch(
			`${API}/repos/${repository}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`,
			{
				headers: {
					accept: "application/vnd.github.raw+json",
					"x-github-api-version": "2022-11-28",
					"user-agent": "telos-console",
					authorization: `Bearer ${token}`,
				},
			},
		);
		if (response.status === 404) return undefined;
		if (!response.ok)
			throw new Error(
				`GitHub GET ${path} answered ${response.status}: ${(await response.text()).slice(0, 200)}`,
			);
		return response.text();
	}

	async branchHead(
		token: string,
		repository: string,
		branch: string,
	): Promise<string> {
		const result = await call<{ commit: { sha: string } }>(
			`/repos/${repository}/branches/${encodeURIComponent(branch)}`,
			{ token },
		);
		return result.commit.sha;
	}

	async createCheckRun(
		token: string,
		repository: string,
		check: CheckRun,
	): Promise<void> {
		await call(`/repos/${repository}/check-runs`, {
			method: "POST",
			token,
			body: JSON.stringify({
				name: check.name,
				head_sha: check.sha,
				status: check.status ?? "completed",
				conclusion: check.conclusion,
				...(check.detailsUrl ? { details_url: check.detailsUrl } : {}),
				output: { title: check.title, summary: check.summary },
			}),
		});
	}

	async upsertComment(
		token: string,
		repository: string,
		number: number,
		marker: string,
		body: string,
	): Promise<void> {
		const comments = await call<{ id: number; body: string }[]>(
			`/repos/${repository}/issues/${number}/comments?per_page=100`,
			{ token },
		);
		const existing = comments.find((comment) =>
			comment.body.startsWith(marker),
		);
		const text = `${marker}\n${body}`;
		if (existing) {
			await call(`/repos/${repository}/issues/comments/${existing.id}`, {
				method: "PATCH",
				token,
				body: JSON.stringify({ body: text }),
			});
		} else {
			await call(`/repos/${repository}/issues/${number}/comments`, {
				method: "POST",
				token,
				body: JSON.stringify({ body: text }),
			});
		}
	}
}

type GitHubPull = {
	number: number;
	title: string;
	html_url: string;
	state: "open" | "closed";
	draft: boolean;
	head: { sha: string; ref: string; repo: { full_name: string } | null };
	base: { ref: string; repo: { full_name: string } };
};
function pullView(pull: GitHubPull): PullRequest {
	return {
		number: pull.number,
		title: pull.title,
		url: pull.html_url,
		state: pull.state,
		draft: pull.draft,
		sha: pull.head.sha,
		branch: pull.head.ref,
		base: pull.base.ref,
		fork: pull.head.repo?.full_name !== pull.base.repo.full_name,
	};
}
