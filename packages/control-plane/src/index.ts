export type {
	BuildManifest,
	DeploymentPlan,
	DeploymentReceipt,
	DnsProvider,
	EnvironmentConfig,
	Host,
	PreviewPolicy,
	PreviewRecord,
	Provider,
	TelosConfig,
} from "telos/platform";
export { bindDatabases } from "./bind-databases.ts";
export {
	answers,
	type BindingResolution,
	type ResolvedBindings,
	resolutionProblem,
	resolveBindings,
} from "./bindings.ts";
export {
	type ConfigSource,
	configSource,
	forgetConfig,
	loadConfig,
	loadConfigFile,
	loadHost,
	overrideConfig,
} from "./config.ts";
export { deployStage } from "./deploy.ts";
export {
	destroyStage,
	type RemovalSubject,
	removalSubject,
} from "./destroy.ts";
export {
	connectionOfSecret,
	connectionSecretName,
	materializeConfig,
	materializeProvider,
} from "./document.ts";
export { localHost, stageDirectory } from "./local-host.ts";
export {
	forksOf,
	type InstanceConsumer,
	type InstanceUseContext,
	instanceConsumers,
	instanceDeletionProblems,
} from "./ownership.ts";
export {
	listPreviews,
	type PreviewStatus,
	previewContext,
	previewRecord,
	previewStatuses,
	updatePreview,
} from "./previews.ts";
export type { Assignment } from "./program.ts";
export {
	assignProviders,
	isWholeStage,
	presentKinds,
	providerForComponent,
	sliceFor,
	slicePlan,
} from "./program.ts";
export {
	ensurePulumi,
	pulumiInstalled,
	pulumiRoot,
	pulumiVersion,
} from "./pulumi-cli.ts";
export { type ReapResult, reapExpired, reapPreviews } from "./reap.ts";
export { type RemoteHostOptions, remoteHost } from "./remote-host.ts";
export {
	accessBindings,
	type BoundDatabase,
	type ClaimOptions,
	confirmResourceOwner,
	DEPLOY_TAKE_OVER,
	destroyResource,
	type ForgetResourceOptions,
	forgetResource,
	type ProvisionOptions,
	provisionResource,
	pulumiRunner,
	type ResourceResult,
	type ResourceRun,
	type ResourceRunner,
	recordedUses,
	resolveDatabases,
	resourceKey,
	resourceProgram,
	resourceStack,
	type SecretLookup,
	type ToCreate,
	type Unbound,
	unboundMessage,
} from "./resources.ts";
export {
	type BasePreviewSettings,
	basePreviewSettings,
	configTarget,
	confirmTarget,
	previewBases,
	removalRoute,
	resolveScope,
	type StageScope,
	scopeFor,
	stageConfig,
	stageTarget,
} from "./scope.ts";
export {
	findStageSecret,
	readStageSecret,
	type SecretSource,
	SHARED_SECRETS,
	stageSecrets,
} from "./secrets.ts";
export {
	planDeployment,
	providerFor,
	readPlan,
	requiredSecrets,
	stageProviders,
	stageShape,
} from "./stage.ts";

export { saveWorkspaceBinding } from "./workspace.ts";
