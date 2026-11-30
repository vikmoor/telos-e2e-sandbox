import { defineModule } from "telos/module";
import { consoleSessionKey } from "./access/secrets.ts";
import { consoleDb } from "./database/console.database.ts";
import { authGet, authPost } from "./features/auth/betterAuth.api.ts";
import { getCatalog } from "./features/catalog/catalog.api.ts";
import {
	getDomainModel,
	getStoryboard,
} from "./features/catalog/review.api.ts";
import {
	getConfig,
	putConfig,
	removeEnvironmentConfiguration,
	saveEnvironment,
} from "./features/config/config.api.ts";
import {
	announceAws,
	awsLink,
	connectAws,
	teardownAws,
	verifyAws,
} from "./features/connections/aws.api.ts";
import {
	cloudflareZones,
	connect,
	disconnect,
	labelConnection,
	listEnvironmentConnections,
	listWorkspaceConnections,
} from "./features/connections/connections.api.ts";
import {
	githubComplete,
	githubDirectories,
	githubInstallComplete,
	githubInstallUrl,
	githubManifest,
	githubRepositories,
	githubWebhook,
} from "./features/connections/github.api.ts";
import { deployActivity } from "./features/deploys/activity.api.ts";
import {
	deployDiff,
	failDeploy,
	listDeploys,
	reapPreviews,
	retryDeploy,
} from "./features/deploys/deploys.api.ts";
import {
	resumeDeploys,
	rollbackDeploy,
	rollbackOptions,
} from "./features/deploys/rollback.api.ts";
import {
	deployEnvironment,
	destroyEnvironment,
	getPreview,
	listEnvironments,
	listPreviews,
	removePreview,
} from "./features/environments/environments.api.ts";
import { environmentHealth } from "./features/health/health.api.ts";
import {
	createProject,
	detectProject,
	listProjectsApi as listProjects,
	removeProjectApi as removeProject,
	setProjectRepository,
} from "./features/projects/projects.api.ts";
import {
	approvePullRequest,
	deployPullRequest,
	getPullRequest,
	listPullRequests,
	mergePullRequest,
	protectEnvironment,
} from "./features/pulls/pulls.api.ts";
import {
	environmentApplication,
	listDeclared,
	setServiceRunsOn,
} from "./features/resources/application.api.ts";
import { putBindings } from "./features/resources/bindings.api.ts";
import {
	copyInstances,
	createInstance,
	deleteInstance,
	environmentInstances,
	failResourceJob,
	resourceJobLog,
} from "./features/resources/instances.api.ts";
import {
	failInspection,
	getRequirements,
	readRequirements,
} from "./features/resources/requirements.api.ts";
import {
	exportWorkspaceState,
	runnerRpc,
} from "./features/runner/runner.api.ts";
import {
	listProjectSecrets,
	listSecrets,
	listSharedSecrets,
	setProjectSecret,
	setSecret,
	setSharedSecret,
	unsetProjectSecret,
	unsetSecret,
	unsetSharedSecret,
} from "./features/secrets/secrets.api.ts";
import {
	scheduledSync,
	syncWorkspace,
} from "./features/workspace/reconcile.api.ts";
import { workspaceAws } from "./features/workspace/workspace.api.ts";
import {
	acceptWorkspaceInvitation,
	createWorkspace,
	deleteWorkspace,
	getMe,
	getWorkspaceInvitation,
	getWorkspaceSettings,
	inviteWorkspaceMember,
	listWorkspaceMembers,
	removeWorkspaceMember,
	revokeWorkspaceInvitation,
	updateWorkspaceMemberRole,
	updateWorkspaceSettings,
} from "./features/workspace/workspaces.api.ts";
import { authPort } from "./ports/auth/auth.port.ts";
import { awsAccess } from "./ports/aws/aws.port.ts";
import { controlStore } from "./ports/control/control.port.ts";
import { executor } from "./ports/executor/executor.port.ts";
import { github } from "./ports/github/github.port.ts";
import { hostPort } from "./ports/host/host.port.ts";
import { integrations } from "./ports/integrations/integrations.port.ts";
import { probe } from "./ports/probe/probe.port.ts";
import { vaultPort } from "./ports/vault/vault.port.ts";

/**
 * Everything the console knows, read from the workspace: the same bucket
 * the CLI deploys through. Projects have environments; environments have
 * previews, deploys, resources, and secrets; the workspace has connections.
 * The console keeps no data of its own beyond browser sessions, and writes
 * only what it owns: configuration, secrets, connections, project records,
 * and the deploys it runs.
 */
export default defineModule({
	name: "registry",
	endpoints: {
		deployActivity,
		getRequirements,
		readRequirements,
		failInspection,
		scheduledSync,
		syncWorkspace,
		listPullRequests,
		getPullRequest,
		approvePullRequest,
		mergePullRequest,
		deployPullRequest,
		protectEnvironment,
		authGet,
		authPost,
		getMe,
		createWorkspace,
		deleteWorkspace,
		getWorkspaceSettings,
		updateWorkspaceSettings,
		listWorkspaceMembers,
		inviteWorkspaceMember,
		revokeWorkspaceInvitation,
		getWorkspaceInvitation,
		acceptWorkspaceInvitation,
		updateWorkspaceMemberRole,
		removeWorkspaceMember,
		listProjects,
		createProject,
		setProjectRepository,
		removeProject,
		detectProject,
		getConfig,
		putConfig,
		saveEnvironment,
		removeEnvironmentConfiguration,
		listEnvironments,
		destroyEnvironment,
		deployEnvironment,
		listPreviews,
		getPreview,
		removePreview,
		reapPreviews,
		listDeploys,
		retryDeploy,
		failDeploy,
		rollbackOptions,
		rollbackDeploy,
		resumeDeploys,
		deployDiff,
		getCatalog,
		getDomainModel,
		getStoryboard,
		listDeclared,
		environmentApplication,
		environmentInstances,
		createInstance,
		deleteInstance,
		copyInstances,
		failResourceJob,
		resourceJobLog,
		setServiceRunsOn,
		putBindings,
		runnerRpc,
		exportWorkspaceState,
		listSecrets,
		listProjectSecrets,
		setProjectSecret,
		unsetProjectSecret,
		setSecret,
		unsetSecret,
		listSharedSecrets,
		setSharedSecret,
		unsetSharedSecret,
		environmentHealth,
		listWorkspaceConnections,
		listEnvironmentConnections,
		connect,
		labelConnection,
		disconnect,
		cloudflareZones,
		connectAws,
		awsLink,
		announceAws,
		verifyAws,
		teardownAws,
		githubInstallUrl,
		githubInstallComplete,
		githubManifest,
		githubComplete,
		githubRepositories,
		githubDirectories,
		githubWebhook,
		workspaceAws,
	},
	databases: [consoleDb],
	ports: [
		authPort,
		hostPort,
		vaultPort,
		controlStore,
		integrations,
		awsAccess,
		github,
		executor,
		probe,
	],
	secrets: [consoleSessionKey],
});
