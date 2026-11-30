# The Telos model

| Word | Meaning |
|---|---|
| Workspace | Telos installed in an AWS account: console, worker, connections, state, and secrets. |
| Provider | A vendor Telos can deploy to or use: AWS, Neon, Cloudflare, and others. The list is built into Telos. |
| Connection | One account or key at a provider, connected to the workspace: an AWS account linked by a role, or an API key. A workspace can hold several connections to one provider. See [Connections and providers](#connections-and-providers). |
| Project | A named set of resources and at most one application, whose code lives in one GitHub repository (optionally a subdirectory) and whose name matches `telos.app.ts`. A project may have no repository. Its identity is its name; its lifecycle is `active` or `forgetting` (see [Projects](#projects)). |
| Environment | A permanent copy of a project following one exact Git branch. Its name stays the same across deployments. |
| Preview | A temporary copy of an environment, its base, that expires: one per pull request into its base's branch (`pr-<number>`), or a named one made by hand with `telos preview create`. Its base and source are fixed for its lifetime. In code a `PreviewRecord` (see [Preview records](#preview-records)). |
| Target | What something belongs to: an environment, or a preview with its base. A deploy, a receipt, a resource instance, and a resource job each record one. In code a `Target`: `{ kind: "environment", name }` or `{ kind: "preview", name, environment }`. |
| Stage | The name a target is deployed and filed under: an environment's or a preview's name. Storage, receipts, and the CLI's `--env` use it; code derives it with `targetStage`, and classifies a bare one with `resolveTarget`. |
| Application | What a project's code deploys as one unit at one commit: its services. A project has at most one. |
| Module | A boundary inside the application's code, declared with `defineModule`. It owns endpoints, databases, ports, and secrets, and other modules call it through a generated client. |
| Service | A deployed part of the application: a runtime or a web app. |
| Runtime | A service that runs modules and answers their endpoints. By default an application has one, named `application`, holding every module. An application can name several, each holding some of its modules. |
| Resource | Infrastructure a project owns apart from any commit: a database today. It has one instance per environment, and a preview may hold its own; it is created through a connection. See [Instances](#instances). |
| Instance | One target's copy of a resource: where it runs, its state, and where its data came from. Addressed by a `ResourceInstanceRef` (`{ kind, name, owner }`); stored and read as a `ResourceRecord`. |
| Claim | Whose operation an instance being created or removed is: a console resource job, a deploy, or the CLI by hand. In code an `OperationClaim` (see [Claims](#claims)). |
| Resource job | Work the console queues on one instance: creating or deleting one Telos makes, or recording, replacing, or forgetting an external database. One per instance at a time. In code a `ResourceJob`, its work a `ResourceWork`. |
| External database | A resource Telos did not create: a database you already run, known only by its connection URL. Telos never creates, copies, or deletes it. Recording it, replacing its URL, and forgetting it are resource jobs. |
| Binding | Which resource answers a name the application declares, per environment: the resource of the same name by default. Each declared database needs a resource of its own. |
| Requirements | What the code declares it needs at one exact repository commit: runtimes, web apps, databases, and secrets. Read before deployment by an inspection, a worker job keyed by the exact source. In code an `Inspection`. |
| Runs on | The provider, connection, and region a service is deployed to, or a resource instance lives in. The environment's by default; each service can name its own. In code a `Placement`, read from a `ProviderSpec` only through `placementOf`. |
| Deploy | One attempt to deploy or remove a target's application. It records its commit, deployment-settings revision, origin (a pull request, a branch, or by hand), why it was made, status, logs, and result. Its identity is its commit, source, and settings revision (see [Deploys and runs](#deploys-and-runs)). |
| Run | The console's stored record of one deploy: its frozen request, why it exists (its `Trigger`), and its execution state. In code a `Run`; `Deploy` is the projection the console shows. |
| Receipt | What a successful deploy writes of what it put up at a stage: its target, commit, revisions, services, and the instance and access `generation` that answered each database. A stage's newest receipt is its current one. In code a `DeploymentReceipt`. |
| Deployment footprint | What one deploy or removal attempt may leave behind, written before it changes any infrastructure: its target, attempt, and the resource instances its application is given. In code a `DeploymentFootprint` (see [Bindings, receipts, and removal](#bindings-receipts-and-removal)). |
| Live deploy | What is running on an environment or preview now: its newest successful deploy that put the application up and wrote the current receipt. Nothing is live once the application is removed. |
| Rollback | Making an earlier successful deploy live again, as a new deploy with that deploy's commit and settings. Databases and secrets are not rolled back. |
| Approval | A person's acceptance of one current pull request preview, valid while its code, its base's settings, and the deployed preview are unchanged. |

## Who owns what

Code owns resource declarations and migrations. The console owns hosted
configuration, deployment, and review. GitHub owns repository history and code
reviews. Local development uses the CLI.

An environment's provider runs its services by default. Each one
can run on another provider by kind and name. A database is never part of
that: each is a resource, created on its own and bound to the name the application
declares. A preview gets its own instance of each bound resource, removed with
the preview, unless its base's settings say to share the base's instance
(or the base's is an external database). Runtime memory and timeout are separate settings; changing them
does not stop provider inheritance. Preview settings belong to their
base environment. Connections belong to the workspace; application secrets may
belong to an environment, a project, or the workspace.

## Projects

Forgetting a project (which must own nothing) first marks its index entry
`forgetting`, which reserves the name and admits no new work for it (it is
listed as being removed); then removes what the console kept of it under
that name (approvals, rollback records, requirements, runs, history,
footprints); and only then removes the entry, freeing the name. A forget cut
short stays `forgetting` until removing it again, or the worker's next pass,
finishes it. A project made again under the name inherits none of the old
one's records; its settings document and secrets stay, deliberately.

## Targets and names

An environment and a preview both deploy and both hold resource instances,
each under its own name. A preview's `environment` in its `Target` is its
base; elsewhere a preview's base is called `base` (`BasePreviewSettings`,
the base and its preview settings as a preview takes them, and
`PreviewContext`), and `forkOf` is only where an instance's data was
copied from (see [Instances](#instances)). A deploy records its target,
and so does the receipt it writes; a resource instance and a resource job
each record their owner as a target.

A bare name is classified in one place, `resolveTarget`: a
configured environment, then a base the caller names (`--from`), then a
preview record, then (code-declared configuration only) a preview prefix,
and otherwise an environment that is not configured. A receipt whose target
is a preview with no record of its own (a removal cut short after deleting
the record and before the receipt) reads, at every host, as that preview's
record (`previewRecordFromReceipt`, made by hand and already expired), so it is
listed, resolved, and removed as the preview; only a receipt whose target
is an environment makes an environment exist (`environmentsOf`). The names
are kept apart both ways: an environment cannot take a preview's name
(`environmentNameProblem`), and a preview is not created under the name of
an environment whose receipt or instances are on file, declared or not
(`previewNameProblem`).

A console deploy or removal is resolved once, when the console requests
it: its snapshot (`ConsoleDeploySnapshot`) carries its `action` and
`target`, the command the worker runs names only the stage, and the
worker's `deployStage` or `destroyStage` take that target as given (a
snapshot without it is refused, `runnerTarget`),
checking it against the records (`confirmTarget`: the stage, a preview
record or configured environment of the same name, `previewBaseProblem`)
and never classifying the name again, so a removal recorded as an
environment's never removes a preview of its name, nor one recorded as a
preview's an environment.

Console routes under `/projects/:project/environments/:environment` accept
a preview's name too; each handler that treats the two differently
resolves the name to a target once (`environmentTarget` /
`projectTargets`), and one that is only for an environment (deploying or
tearing down by hand, resuming deploys) refuses a preview's name. A view or
API field holding a name that may be a preview's is called `stage`, never
`environment`, with one exception: a deploy's receipt summary
(`DeploySummary.environment`, the stage the receipt was written under) is
saved inside run records and archived history and returned under that name
by the deploy and environment routes, so it keeps it; the run's `target`
says whether it is an environment's or a preview's.

A preview's name, and any name of the form `pr-<number>`
(`pullRequestPreviewName`), is never an environment's: both configuration
validators refuse the reserved pattern (`environmentNameProblem`), and the
console refuses an existing preview's name. A configuration that declares
an environment under an existing preview's name still resolves it as that
environment (the precedence above), but `stageTarget` takes what the caller
does with it: a deploy is refused, saying how to repair it, and a removal
addresses the preview.

## Preview records

The console makes a preview for a pull request into its base's branch and
removes it when the pull request closes; `telos preview create <name> --from
<environment>` makes a named one by hand, for a project whose environments
run on this machine. No preview is made for a pushed branch. A pull request
retargeted to another environment's branch has its preview removed and then
created again on the new base.

A preview's base is fixed: where a named base meets a preview record that
names another (`stageTarget` in the control plane, `submit` in the
console), the deploy is refused (`previewBaseProblem`), and a preview
record is never rewritten with another base. So is its source
(`PreviewRecord.source`): a deploy of another repository or directory is
refused (`previewSourceProblem`). In the console both, and a preview
blocked for repair, are one check (`previewAdmissionProblem`) that
`submit` makes when a run is queued and `start` makes again just before
its build, failing the run in phase `configuration` with nothing built:
a preview's record is written by its first deploy's build, so a run
queued before it existed is judged on what it says when the run starts.
Every write of a preview
record is conditional on the record it was derived from
(`putPreviewIfUnchanged`, `deletePreviewIfUnchanged`; `updatePreview` in
the control plane reads, re-checks, and writes again on a conflict), so of
two first deploys of one name one creates the record, and the other is
refused before anything changes if it names another base or another
source: the control plane's first write of a deploy (`deployStage`) checks
both before anything is bound, built, or recorded. No preview is made for
a branch: `telos deploy --origin branch` deploys only an environment. A stored preview
whose record, owned instances, and recorded shares disagree on its base is
blocked for repair (`previewRepairProblem`): its deploys are refused and it
can be removed.

A `PreviewRecord` is a union on its `origin` (a pull request's names its
`number`; one made by hand, `manual`, may name either), stored as it is
read, and read at every host through `decodePreviewRecord`, which refuses
any other shape: an origin missing what it needs, a field of another type.
A preview record keeps
`resources`, a `PreviewResourceUse` per resource (`own` with its `data`, or
`share` with its base's instance, an `EnvironmentInstanceRef`); a stored
record without them, or sharing anything but an environment's instance, is
refused when read. What a
preview's settings say for one resource is a `PreviewDatabaseRule`: its own
instance, forked or fresh (`PreviewData`), or a share of its base's. An
`own` decision's `data` is the intent when it was decided, never corrected;
whether the instance was in fact copied is the instance's `forkOf`, and the
two differ when the base's provider stopped forking before the instance
was made (it then starts empty). A record is written with its decisions,
empty when it is created. It says where the preview was made from
(`source`) by who made it: a console run always names its source, which
every later write keeps; the CLI on this machine names none. An instance made by hand for a preview
(`telos resource create --env <preview>`) agrees with the decision its
deploy recorded for that resource, or is refused (`previewInstanceProblem`):
never beside a share, never fresh where a fork was decided or the reverse,
and never before its deploy has recorded one.

Whether a preview exists has one definition (`previewExists`): it has a
record, as `getPreview` reads it (its stored record, or one read from a
receipt left without a record), or a resource instance is recorded as a
preview's under its name, of any base. Runs, secrets, and stack state do
not count. A pull request's closing or retargeting removes its preview only while it
exists (expiry, the closing of a preview made from another source, and an
operator's removal start from its record, so they agree), run compaction
keeps a run for a preview's sake only while it exists, and a console run's
removal of a preview that no longer exists succeeds with nothing to do (by
hand, naming a stage with nothing to remove is still an error).

## Instances

An instance named by its owner is a `ResourceInstanceRef`: `{ kind, name,
owner }`, the project implied by where it is kept. It is the one instance
address (a console resource job adds its project), and an instance's
`forkOf` is one too. A record or a reference is compared with an address
only by `filedAt`: the same kind and name, filed under the address's
owner's stage; it compares two references too. A resource
instance is filed under its owner's stage name, and every record names its
owner; whether a target holds an instance is `heldBy`, the one answer every
reader asks. A stored record is read once, at the storage boundary
(`decodeResourceInstance`, whose `provider` must be a placement naming
exactly one provider, `readPlacement`), and one in any shape but the
current one is refused with a message saying to remove it and create the resource again.

`forkOf` is always an environment's instance (`EnvironmentInstanceRef`),
checked against its record when the fork is made, and never a say in how
long the copy lasts, which `removedWithOwner` derives from the owner alone.
It is recorded only when the provider actually copied (`forksOn`, from the
`forks` column of `PROVIDER_PACKAGES`: Neon's databases); elsewhere the
instance starts empty and records none. Once an instance is on record its `forkOf` never
changes (`lineageProblem`): provisioning it again with no source keeps it,
with the same source is accepted, and with another (or any, for one that
started empty) is refused before anything is claimed. A Neon instance's
physical identity is a `NeonIdentity` (project, branch, and for a fork the
`parentBranch` it was created from), read only through `readNeonIdentity`;
a fork branches from its source's branch, and a branch, once created, is
never asked for another parent.

A preview's own instance is removed with the preview; an environment's
stays until it is deleted on purpose, whether it was forked or started
empty. An instance is not removed while any deploy of the project uses it,
a deploy that did not complete was to hand it to its application (a
deployment footprint names it), a preview is recorded to share it, or an
instance was forked from it.

An instance's state is a `ResourceState`: provisioning, ready, destroying,
or failed, a failure saying what failed (`during`: provision or destroy) and
why; a ready instance names its access `generation`. A failed removal is
retried only as a removal and answers no binding.

### Claims

Provisioning and destroying also say whose operation it is: a `claim`
(`OperationClaim`: an id, when, and whether a console resource job, a
deploy, or the CLI by hand made it; a job's claim is its job id). An
operation's first write puts the instance in flight under its claim,
conditionally on the record it checked (`putResourceIfUnchanged`), and is
refused before any provider work while another operation's claim is in
flight; every later write (to ready, to failed, the final delete) is
conditional on the record still carrying its own claim (`putIfClaimed`,
`deleteIfClaimed`), and an operation that finds it gone stops, writes
nothing, and reports that it was superseded (`SupersededError`). So one
operation owns an instance from its first write to its last.

A claim is resumed only by the same claim (a console job cut short and run
again), and taken over only explicitly (`TakeOver`), never by age: by a
console job when the queues show the claiming job is no longer in flight,
or for a deploy's claim no deploy of the project is running
(`consoleJobTakeOver`); by a deploy only from an earlier deploy
(`DEPLOY_TAKE_OVER`, whose rule is `resumableByDeploy`); by the CLI only
with `--take-over`. The new claim names what it took over (`tookOver`). A
preview's own instance a deploy left provisioning resolves as `to-resume`
(`BindingResolution`), so the pre-deploy check, the deploy, and the binding
views agree that the next deploy finishes it; any other instance in flight
is `not-ready`.

### Writing instances and external databases

Recording and forgetting an external database write conditionally on the
record they checked, so of two that read the same record one wins. An
external database is only ever an environment's: `adoptExternalResource`
takes an `EnvironmentInstanceRef` and refuses a preview's owner
(`externalOwnerProblem`, which the console and the CLI ask through
`externalDatabaseRef` before they start).

One type, `ResourceRecord`, is both read and written, and is stored as it
is (its `source` and its structured `forkOf` included): the host's write
(`putResourceIfUnchanged`, and `putIfClaimed` through it) takes it and
checks it with the same `decodeResourceInstance` every read goes through,
which validates each field, and an instance changes state through
`inState`. The local host makes each conditional write (and its secrets'
compare-and-set) holding a workspace lock, `.telos/host.lock`, so it is
exclusive across processes too (`withWorkspaceLock`).
`HostRecords` has no unconditional writer of instances or preview records;
tests add them to any host with `withFixtures` (`telos/platform/fixtures`),
built on the conditional writes.

### Sealed access

A database's access is what an application needs to use it: its
connection URL, and a direct one for migrations where that differs
(`DatabaseAccess`). It is sealed by the workspace and never part of the
record. ("Connection" alone always means a provider account, never this.)
A ready record names the `generation` of the sealed access it was
committed with: access is sealed as a new generation, never changed
(under the reserved stage `_resource-connections`, `RESOURCE_ACCESS_STAGE`), before the record
naming it is published; every reader uses the generation its record names
(`accessOf`); and only the generation a deleted or replaced record
named is removed. A deploy gives the application the access its record
names and records that generation on its receipt; a
deployed application keeps it until it is deployed again. `accessDrift`
reads each of the receipt's databases in one of four states: `current`
while the ready record still names its generation; `earlier` after a
replacement (the record is ready and names another); `uncertain` while
the record is not ready (provisioned again and failed, or in flight: it
keeps its generation but vouches for nothing); and `unknown` when no
record answers there now. Every state but `current` is an access problem
(see Live deploys, rollbacks, and approvals). Retiring the old generation removes only the workspace's
sealed copy: what the application holds in its configuration is not
touched. A database that cannot be given its access is `no-access`
(`Unbound`). So a record's details never meet another generation's
URL, a failed replacement leaves the committed record and access as
they were, and a forget never removes the access of one recorded again
since. A publication whose outcome is unknown is never taken as not
published (`publishGeneration`): when the conditional write does not
answer that it succeeded (it threw, or answered false, which a retry of a
write that committed also does), the record is read back. Naming the new
generation, it was published; naming another after the write answered,
it lost and its generation is removed; otherwise (the write threw, or the
read failed) the outcome is unknown and the generation is kept. A job's
sealed input (`_resource-job-inputs`) follows the same rule: one whose
job may have been queued is kept. Generations no record names are swept
after an hour (`sweepAccessGenerations`), and inputs no job needs likewise
(the console's `sweepJobInputs`).

### Bindings, receipts, and removal

What answers each declared database is decided only by `resolveBindings` in
the control plane, which the deploy, the console's pre-deploy check, and
its binding views ask; two declared databases answered by one resource are
refused (`databaseBindingProblems`). A deploy records which instance
answered each name (its own, or for a preview that shares one, its
base's): before it changes anything, in its deployment footprint, and once
it completes, on its receipt.

A deploy publishes its receipt only over the one it read before changing
anything, and a removal deletes only the receipt it read
(`putReceiptIfUnchanged`, `deleteReceiptIfUnchanged`): a build that
outlived its run fails as superseded rather than overwrite a newer
deploy's. Having applied (or torn down) already, it first writes its
footprint again, timed now, so the records show that what runs at the
target is uncertain until it is deployed again. Removing the application removes the stage's receipt. A receipt
(`DeploymentReceipt`) is stored as it is read, through `decodeReceipt`: it
names its target, whose name is its stage, and per database (`ReceiptDatabase`) the resource bound and either
the `instance` that answered with its access `generation`, or that the
stage's own provider realized it (`realizedBy: "stage"`, written by a
provider that runs the whole stage, such as `local`), which holds no
instance. Every field the type requires is checked, and each optional one
where present. A preview's deploy renews its record only after publishing
its receipt; once published, a renewal that fails is logged, never fails
the deploy.

A deploy that did not complete leaves its `DeploymentFootprint`, written
before any of the application's infrastructure changed. It is kept through
a failed update, an interruption, or a receipt never published. A stored
footprint is only ever discarded by a later deploy of its target that
completes, or by a removal of its target that tears the target's stack
down and completes: never by age, and never because other records of the
target are missing. A removal writes one too, marked `removal`, naming what
the target's receipt used, before it tears anything down. A provider that
realizes the whole stage writes none. Every host reads one through
`decodeFootprint`. An outstanding one
(`footprintOutstanding`: no receipt of its target was written after it, nor
by its own attempt; "after" by time, both the workers' clocks,
which holds while those clocks agree to within the gap between two runs of
a project, which never overlap) is a use of every instance it names, beside receipts
and recorded shares (`instanceConsumers`), and the one fact that what runs
at its target is uncertain (`unresolvedAttempt`, read by the console's
`liveState`). Which stored footprints are outstanding is decided only by
`outstandingFootprints`, against the receipts alone. A removal retries
retiring its footprints once and otherwise fails, saying to remove the
stage again, so one that ends cleanly leaves none behind. A preview left
with only a footprint (no record, receipt, or instances) still counts as
there for removal, which tears its stack down before retiring it; the
console lists it under its base, read from its newest footprint, so Remove
preview can reach it.

A worker runs the application's own Telos, which records the worker
protocol it speaks with each commit's requirements (`WORKER_PROTOCOL`); a
commit whose Telos speaks another, or none, is refused as too old. An
environment exists on account of footprints only while one is
outstanding. Removing a stage acts on what is
there (`removalSubject`): its receipt, a stored footprint of it, an
existing preview (`previewExists`: a record or instances); a console
removal with nothing there succeeds with nothing to do. `destroyStage`
alone decides and completes a removal: `telos destroy` shows what is there
and asks, then always calls it.

Whether an instance can be removed is decided only by
`instanceDeletionProblems` in the control plane; which environments a
project has, and what removing one's configuration or the whole project
requires, only by the console's `environmentsOf`,
`environmentRemovalProblems`, and `projectRemovalProblems`, over one
`ProjectInventory`.

## Connections and providers

The providers Telos knows are one table (`providers.ts`): `PROVIDERS`,
the vendors a connection is to and how each authenticates, and
`PROVIDER_PACKAGES`, the packages a document names, what each realizes,
the environment slots it fills, and the vendor whose connection it takes.
What a document may place where (`KNOWN_PROVIDERS`, `placeableOn`) and
what a vendor offers (`providerCapabilities`) derive from it; each
package's `Provider.supports` must agree with it, which a test checks. A
`Connection` pairs a provider with the credential it authenticates with; a
stored record is read through `decodeConnection`, and one that does not
fit reads as an `InvalidConnection` with its `problem`. A record is
written as a `NewConnection`, whose status and credential agree: verified
or connected only with its complete credential (an AWS role with the
`roleArn` it was verified against, the GitHub App registered); a record
read is written again only through `writableConnection`. Deploys and
resource work take a `UsableConnection`, obtained only from
`usableConnection`. A `ProjectRecord` names a `directory` only with its
`repository`. Where code comes from is a `SourceIdentity`: a repository
and a normalized directory, made from a project record or a deploy's frozen
source by `sourceIdentity` (the one normalizer) and compared by
`sameSource` (the one equality; a repository in any case), or, for a
repository alone, `sameRepository`. As one string it is `sourceKey`, with
exactly one `:` between its parts (a `%` or `:` inside a part is written
`%25` or `%3A`), which a delivery key holds. Pointing a
project at another source is a transition (`SourceChange`): automatic
deploys, the delivery key of a new automatic run, which preview a pull
request deploys to, and rollback's `same` all include the source, so the
new source deploys again at the same commit and settings, and a preview
made from the old one (`PreviewRecord.source`, `previewSourceProblem`) is
left to expire, its own pull request's closing, or an operator.

Which connection a provider spec uses is `specConnection`: the one it
names (`neon:work`, or `work` under `neon`), the one its key's secret name
refers to, or, when it names neither, its provider's default connection,
the unqualified id (`neon`), which a deploy falls back to through the
provider's old stage secret (`NeonApiKey`). Never a named one: a spec that
names no connection depends on `neon`, never on `neon:work`. An AWS spec
that names no link uses the workspace's own account and no connection.

A connection is not removed while anything depends on it. Removing one in
the console (`disconnect`), tearing down a linked AWS account's stack
(`teardownAws`, refused before anything is deleted there), and `telos
connection unset` all ask the same rule and refuse with the list. The
records half is `connectionRemovalProblems` in the control plane, which the
CLI asks as it is:

- each resource instance whose recorded provider spec resolves to it;
- each configured environment whose `provider`, `dns`, or a service's spec
  resolves to it, in the stored document, in whichever shape it was
  written;
- each resource job queued or running that creates an instance through it,
  and each deploy queued or running whose frozen settings for its target's
  environment resolve to it (read from the console's queues as stored);
- for `github`, each project with a repository.

The console's `connectionRemovalProblems` adds each preview whose removal
would run with kept frozen settings (`removalInputs`) naming it for the
preview's base. That is all a job needs: a console job materializes only
the environment its target needs (`materializeConfig`'s `only`), keeping
every other environment of its frozen settings by name and settings
alone, so a connection only another environment names is never read. Inputs kept only for rollback do not count: a rollback
whose settings name a missing connection fails before anything changes.
Receipts are not consulted: they record which packages realized a stage,
not through which connection. Replacing a connection's credential under
the same id is not a removal and stays allowed, for an unusable record too.
The check is a read followed by a delete, with no lease and no conditional
delete for secrets: work admitted after the check that names the
connection is not refused, as with removing a project.

## Placement and settings

A provider spec (`ProviderSpec`, `{ aws: { region } }`) names exactly one
provider. Its one parsed view is `placementOf` (`readPlacement` for stored
data that may be malformed): a `Placement` of provider, connection, region,
and options. Two specs are the same provider when `providerSpecKey` says so,
whatever order their options were written in; materializing a document
gives such placements one provider, and moving an instance compares specs
the same way. Equal settings are decided by one canonical JSON
(`canonicalJson`), which the deployment-settings revision uses too.

A deploy's settings have two revisions in code. `documentRevision` is the
saved document's, exactly as stored, and guards saving settings against a
concurrent edit. `deploymentSettingsRevision` is a canonical hash of the
target's environment's whole entry in the document (its `EnvironmentSpec`,
for a preview its base's), and of nothing else in it; a deploy records it,
rollback compares it, and an approval holds while it is unchanged. Because
it is the whole entry and not only what a deploy reads, changing a base's
`deploy` policy, `branch`, or `previews` settings (a TTL included) changes
it for the base and every preview of it: their next deploy is not taken
for a repeat, and their approvals are revoked.

An environment's `deploy` setting is a `DeployPolicy` (`manual` or
`on-push`): whether pushes to its branch deploy it, not why any run exists.
`previews.branches` is retired: it is refused wherever settings are written (`retiredSettingProblems`) and
dropped when a stored document is read (`upgradeConfigDocument`).

## Deploys and runs

A deploy's origin is fixed by an automatic reason (a push deploys a branch;
a pull request's head and closing are of the pull request); a deploy by
hand, such as a retry, keeps the origin of what it repeats. Two deploys
alike in commit, source (repository and directory), and settings revision
build and configure the same thing, and only those three decide whether an
automatic deploy is already done: the newest run with its trigger (the same
target and commit, and for a pull request the same reopening) in the run
store, or, with none there, in the project's archived history, which keeps
each run's trigger, whatever became of it. Identity does not cover resource
access (the sealed URL each database is given, which its receipt records) or
secret values: two such deploys can give the application different access
or secrets, and a changed access or secret deploys nothing by itself.

A run has three running positions (`NotAsked`, `Asked`, `Building`) and one
rule for who ends work in flight (`operatorEnd`). Before it asks the
executor for its build (queued, or running with neither a build nor
`startRequestedAt`: reading requirements, checking settings) it has built
nothing: it fails on its own when its requirements, settings, or source
refuse it, and an operator may cancel it, which records it failed where it
stopped, not forced, as having changed nothing. Once it records asking
(`startRequestedAt`, written before asking) and until that build's id is on
record, it stays running and holds its project whatever error occurs: it
ends only when the build is found by its id and finishes, or is shown not to
exist (a search covering every build since the run began, or the executor
refusing the one request for it), or an operator marks it failed once it is
recovering (its build can be neither found nor shown not to exist), which
records it `forced` and possibly built, never as having changed nothing
(its build may still run, so it is stopped first; one that outlives its run
stops before applying if a later deploy or removal of the target completed,
`assertAttemptCurrent`, but one already past that check can still apply). A
running one with a build ends only with that build. Only the executor's own
answer to a start request is read as refusing it; an error saving what it
answered is not, and a build it started is kept and found again by the next
pass.

Resource jobs and requirement inspections follow the same rule. A build a
resource job may have started holds its project as a run's does; an
operator cancels one while queued or before its build is asked for, and
forces one once its build can be neither found nor shown not to exist. Work
on an external database is done by the worker itself, so only a queued one
is cancelled. A forced job leaves the instance's record under its claim,
which the next job on the instance (or `--take-over` by hand) takes over.
An inspection whose start fails before its build is asked for is tried
again for ten minutes from its first such failure
(`INSPECTION_START_BOUND_MINUTES`), then fails, having read nothing. A
deploy waiting on it fails with it, in phase `requirements`, as it does when
what was read of its commit is no longer on record; retrying it reads the
commit again.

## Live deploys, rollbacks, and approvals

A deploy made with the CLI is live by its receipt alone. While a deploy of
the target that did not complete after that receipt, or a removal of it that
failed, has an outstanding footprint (`unresolvedAttempt`), the live deploy
is uncertain: the receipt may not be all that runs there, and a preview in
that state cannot be approved. A live deploy whose receipt recorded an
access the records cannot vouch for (`accessDrift` says anything but
`current`: `earlier`, it still reaches the access replaced since;
`uncertain`, the record is not ready, so what it reaches cannot be
confirmed; `unknown`, the instance it used is no longer on record) has an
access problem until it is deployed again (`accessProblems`): the
environment's and the preview's views say so, a preview in that state
cannot be approved, and nothing deploys it again by itself. Only
`current` blocks nothing.

An environment is rolled back while its live deploy is a rollback no one
has resumed from; a rollback that is queued, running, or failed has rolled
nothing back. Rollback is the only way to make an earlier deploy live again:
a retry repeats only the newest attempt for its target (`retryRefusal`), so
retrying an earlier successful deploy of an environment is refused and
points to rollback, and one of a preview points to Request preview.

An approval is invalid when the code, its base environment's settings (its
whole entry, as the deployment-settings revision hashes it), or the deployed
preview changes. It is not given, and is revoked, while the preview reaches
a database through an access replaced since it was deployed (its own
instance's or a shared one's): the reviewer would otherwise approve an
application reading another database than the one shown.

## Runs, receipts, and jobs in code

In code, the host files everything under a `project`, and `application`
means the compiled unit `telos.app.ts` declares; the two names are equal, so
a receipt's stored `application` field is also its project's key. Internal
names remain where compatibility requires them: `host` for the workspace
storage adapter, `stage` for a deployment target's name, and `inspection`
for the job that reads a commit's requirements.

A run's request and trigger pair only as `triggerProblem` allows (a `push` with
a branch deploy of an environment, a `pull` with a pull request's deploy of
its preview, `closed` and `expired` with a preview's removal, `manual` with
anything), and the facts a trigger restates are its request's: runs are
made by `pushRun`, `pullRun`, `closedRun`, and `expiredRun`, `submit`
refuses a pair that disagrees, and a stored run with one is refused as
unreadable. An automatic run (a `push` or `pull`) whose source
is no longer its project's when it starts does not start
(`staleSourceProblem`). A run that failed before any build was accepted,
at a recorded step (`failedBeforeBuild`, which archived history is judged
by too), changed nothing: its inputs are never what a preview is removed
with (`removalInputs` in `pulls/removal.ts`, which also takes only runs of
the preview's own source). The runs an environment's removal keeps for its
inputs while a footprint of it is outstanding are another rule,
`environmentRemovalRuns`. A deploy's origin (`DeployOrigin`, one type in
`telos/platform`) is independent of its trigger: a retry or forced
redeploy is `manual` and keeps the origin of what it repeats. A
`DeployRequest` is a deploy or a destroy, and only a deploy by hand of an
environment can be a rollback; a branch origin deploys only an environment
(`DeployOriginated`). A retry repeats the
newest attempt for its target and nothing else (`retryRefusal`, which the
retry route enforces and the deploy list returns as `retryable`). The
`closed` trigger means the pull request's preview is closed: the pull
request was closed or merged, or it was retargeted to another
environment's branch than its preview's base; there is no separate
trigger for retargeting. The delivery key that keeps an automatic run
from being queued twice is derived from its `Trigger` (`deliveryKey`) and
never parsed. What is live is `liveDeploy` in the
console, the only definition rollback and review use. Archived history
also holds a `CliDeploy` (known by its receipt, with no run) and a
`ReapEntry` (a bulk preview cleanup with no single target).

A receipt's `documentRevision` and `settingsRevision` are different facts: the frozen document's revision, and
the deploy's deployment-settings revision.

A resource job's work is `ResourceWork`: `create` and `destroy` for an
instance Telos makes, run as builds, and `adopt`, `replace`, and `forget`
for an external database, done by the worker itself. A `create` names where
the instance goes (`provider`). A job is queued as a
`ResourceJobInput`, in which work on an external database (`adopt`,
`replace`, `forget`) is an environment's: only an environment holds one.
An adopt or replace job holds a reference to its sealed
input (the connection URL under the reserved stage `_resource-job-inputs`),
never the URL. A run, a resource job, and an inspection each go through one
`Execution`: queued, running, succeeded, or failed, with an error only when
failed.

## Kinds

In code, `Provider` is also the type that implements a deployment target.
`ResourceKind` is the kinds that are resources (`database`), `ServiceKind`
the kinds that are services (`runtime`, `webApp`), and `ComponentKind`
either: the kinds a provider realizes. What the application declares of all
three is its declared components (`declaredComponents` in the console).
`ResourceBindings` holds an environment's bindings; the connection details
a stage realizes for later steps are `RealizedOutputs`, not bindings.
