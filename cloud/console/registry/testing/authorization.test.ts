import { useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import { exposedApiRoutes } from "~telos/http";
import { call, SESSION_KEY } from "./support.ts";

const app = useTestApp({ secrets: { ConsoleSessionKey: SESSION_KEY } });

const sample = {
	number: "5",
	project: "shop",
	environment: "dev",
	preview: "pr-5",
	fingerprint: "fp-1",
	name: "NeonApiKey",
	id: "neon",
	kind: "databases",
	owner: "acme",
};

/** Well-formed bodies, since the wire check runs before the handler and would answer 400 first. */
const bodies: Record<string, unknown> = {
	"registry.createWorkspace": { name: "Acme", slug: "acme" },
	"registry.updateWorkspaceSettings": { stateBackend: "telos_managed" },
	"registry.inviteWorkspaceMember": {
		email: "dev@example.com",
		role: "member",
	},
	"registry.updateWorkspaceMemberRole": { role: "admin" },
	"registry.saveEnvironment": {
		revision: "x",
		spec: { provider: { aws: {} }, branch: "main" },
	},
	"registry.removeEnvironmentConfiguration": { revision: "x" },
	"registry.approvePullRequest": {
		runId: "x",
		sha: "x",
		settingsRevision: "x",
	},
	"registry.mergePullRequest": { sha: "x" },
	"registry.setServiceRunsOn": {
		provider: "inherit",
		connection: "",
		region: "",
		revision: "x",
	},
	"registry.putBindings": { databases: { Shop: "Orders" }, revision: "x" },
	"registry.setSecret": { value: "x" },
	"registry.setProjectSecret": { value: "x" },
	"registry.setSharedSecret": { value: "x" },
	"registry.putConfig": {
		revision: "x",
		config: { version: 5, environments: {} },
	},
	"registry.labelConnection": { label: "Work" },
	"registry.connect": { provider: "neon", value: "x" },
	"registry.connectAws": { name: "x", region: "us-east-1" },
	"registry.githubInstallComplete": { installationId: 123, state: "x" },
	"registry.githubManifest": { origin: "https://x.test" },
	"registry.githubComplete": { code: "x" },
	"registry.createProject": { name: "shop", repository: "a/b" },
	"registry.setProjectRepository": { repository: "a/b", directory: "." },
	"registry.createInstance": { kind: "database", name: "Shop" },
	"registry.copyInstances": { from: "prod" },
	"registry.deleteInstance": { confirm: "Shop" },
	"registry.removePreview": { confirm: "pr-5" },
};

/** Better Auth handlers and external webhooks/callbacks are the only routes reachable without a user session. */
const open = new Set([
	"registry.authGet",
	"registry.authPost",
	"registry.githubWebhook",
	"registry.announceAws",
	"registry.runnerRpc",
]);

it("every exposed route but sign-in and callbacks answers 401 to a well-formed request without a session", async () => {
	for (const route of exposedApiRoutes) {
		if (open.has(route.address)) continue;
		const path = route.path.replace(
			/:([a-z]+)/gu,
			(_match, key: string) => sample[key as keyof typeof sample],
		);
		const response = await call(
			app,
			route.method,
			path,
			bodies[route.address],
			null,
		);
		expect(`${route.address} ${response.status}`).toBe(`${route.address} 401`);
	}
});
