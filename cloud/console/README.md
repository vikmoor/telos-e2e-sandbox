# Telos Console

The console is the control plane for GitHub-backed applications in an AWS
workspace. Code declares what an application is made of; the console
configures and deploys it and holds the project's databases as resources.
See [getting started](../../docs/getting-started.md) and the
[model glossary](../../docs/glossary.md).

## Product model

- A workspace owns its connections: the GitHub App and each connected
  provider account or key.
- A project names a GitHub repository and application directory. A project
  with no repository only holds resources.
- A permanent environment follows one exact branch.
- A PR into that branch can have a temporary preview, which belongs to that
  environment and reads its settings.
- A resource is a database the project owns apart from any commit, with one
  instance per environment. A binding says which resource answers each
  database name the application declares.
- A deploy captures a commit and deployment-settings revision before entering
  the queue: a hash of the environment's whole entry in the settings
  document (its `EnvironmentSpec`), or for a preview its base environment's,
  so saving another environment changes neither. The whole entry is hashed,
  not only what a deploy of the target reads: changing a base's `deploy`
  policy, `branch`, or preview settings (a TTL included) changes the
  revision of the base and of every preview of it, so their next deploy is
  not skipped as a repeat and their approvals are revoked.
- A deploy's identity is its commit, source, and deployment-settings
  revision: only those decide whether an automatic deploy is already done.
  Resource access (the sealed URL each database is given) and secret values
  are not part of it, so changing them deploys nothing by itself, even on
  an environment that deploys on push; each receipt records the access
  generation each database was given, and the console says when that is
  no longer the one on record (see Resources).
- A review approves that exact deployed preview. GitHub retains code reviews.

Project settings identify the repository and application directory and hold
project secrets, which every environment reads when it has no value of its
own. Environment settings cover branch, AWS connection, region, automatic
deployment, preview policy, and preview domains (Route 53 or Cloudflare DNS).
An environment's Overview is a canvas of everything in it (see
[The canvas](#the-canvas)): the application's services (its runtimes and web
apps), where each sets what it runs on and AWS runtime memory and timeout, and
the environment's databases, which are created, bound, and deleted there too.
Runtime sizing is independent of provider selection, so a runtime on the
environment's provider can keep custom sizing. Connections are managed at workspace level. Configuration remains JSON internally; there is no raw editor.
Permanent environments currently use provider-generated URLs.

## Requirements

Before a first deployment, the worker compiles an inventory from the exact
repository, application directory, and commit. Reading requirements creates no application
infrastructure. Overview shows the declared runtimes, web apps, databases, and
missing secrets so providers, sizing, and resources can be configured first. A
declared database shows the resource bound to it and that resource's status.
A new branch head needs a new inventory; environments never borrow another
branch's resource list.

Reading a commit's requirements is a worker job (an inspection) that runs as
a build. One whose start keeps failing before the build is asked for (no
GitHub token, or the commit's archive not served: the repository removed
from the GitHub App's selection, deleted, or moved) is tried again on each
pass for ten minutes from its first such failure
(`INSPECTION_START_BOUND_MINUTES`), then fails with the last error: nothing
was asked, so it read nothing. One recorded as read whose recorded
requirements are no longer on record is read again by Read requirements or
by retrying the deploy that needed it. Forgetting a project removes its
inspections before their recorded requirements, so a forget cut short never
leaves a read inspection without its record. An inspection in flight that
will not end on its own is ended by an operator, by the rule in Deployment
lifecycle (Mark as failed on Overview, `POST
/projects/:project/inspections/:id/fail`).

New environments default to manual deployment. Each deployment waits for its own
commit's requirements and validates its frozen settings before running: it
fails in phase `requirements` when its inspection fails or when what was
read of its commit is no longer on record (Retry reads it again). An
automatic deploy (a push's or a pull request's) of a source its project was
pointed away from fails before it waits on that source's requirements
(`staleSourceProblem`, asked first and again just before the build). It also
needs a ready resource behind every declared database, and one resource per
declared database: two names bound to one resource are refused when the
bindings are saved and before a deploy. A preview needs the instance its
record says it shares to be ready, and its base environment's resources
ready until it has its own; its own that an earlier deploy started and did
not finish is finished by the next deploy (shown as "Finished on next
deploy"). What answers each name is worked out by
`resolveBindings` in the control plane, which the deploy, this check, and
the canvas's lines and bindings editors all ask.

## Resources

Each environment's canvas shows its resources. Its Add menu adds a database
(a name, offered and selected so typing replaces it: the first declared name
nothing answers, else a free neutral one; then, folded under Options with a
one-line summary, where it runs, its connection, and its region, each
preselected), so Ctrl K, Enter, Enter creates one; each database's card shows its status
and which declared names it answers, and its drawer deletes it after its name
is typed (with a plain confirm while it is still being created: it holds
nothing yet). Deleting removes the
data and is refused while any current deploy of the project uses the
instance (its own environment's, or a preview's that shares it), while a
deploy that did not complete was to hand it to its application (see
Deployment footprints under Deployment lifecycle), while a
preview is recorded to share it, while an instance was forked from it, or
while a job is in flight on it. The console and the job that deletes it
check the same rule (`instanceDeletionProblems` in the control plane). The canvas also binds declared database names to
resources (in a drawer, or by dragging a line from a runtime to a database),
sets what each preview gets per database (a copy with data, an
empty one, or the base environment's own instance), and, while an environment
has no databases, can copy another environment's resources into it, each
starting empty on the same provider. A preview's canvas shows its instances read-only,
and shows a database it shares as shared, with the environment whose instance
answers it. A preview cannot be copied from: it holds only copies.

The environment routes (`/projects/:project/environments/:environment/...`:
resources, bindings, requirements, deploys, secrets, health) also take a
preview's name. A name the configuration declares is that environment; a
name with a preview record is that preview of its base; any other name is an
environment, which exists as described below. Handlers that treat the
two differently resolve the name once, as they receive it, and refuse
changes a preview takes from its base. Deploying or tearing down by hand
and resuming deploys are for an environment and refuse a preview's name;
asking what a preview can be rolled back to answers nothing. An environment, or an environment's
resource, cannot take a preview's name or a name of the form `pr-<number>`;
an instance filed under a name is used and changed only by the environment or
preview that owns it.

An instance is provisioning, ready, being deleted, or failed, and a failure
says what failed. A failed create can be created again (Retry) or deleted. A job queued on a
database says why it has not started (`waitingFor` on the job,
`jobWaitingFor` in `deploys/waiting.ts`, by the worker's own claiming rules):
a deploy of the project running (no resource job runs beside one) or about
to start first, another job on the same database (a delete behind its
create), or the worker; the card's status line says it ("Waiting · deploy of
pr-5 is running") and the drawer says it in full, with a link to what it
waits for.
A failed delete may have left the database partly in place: it is only
deleted again, never created again, and it answers no deploy until then, so
a deploy bound to it stops and says so. A failed create of an instance that
was ready before (a create run again over it, bringing it back in line with
its record) answers no deploy either, though the access (its connection
URL) it was last committed with is still sealed: the failed attempt may have changed the
instance before it stopped, and only a create that succeeds commits
access known to reach what the record describes. Create it again, and it
answers once that succeeds.

Creating an instance again over a ready one (`telos resource create` run
again) seals the access it returns as a new generation and retires the one
before, as replacing an external database's URL does (publishing the
ready record by the same rule: an unknown outcome is read back, never
taken as not published), and with the same
consequence: the deployed application keeps the URL it was given until it
is deployed again, and the console says it uses the earlier access (it
cannot tell whether the URL changed, since the workspace no longer holds
the earlier one). Retiring removes only the workspace's sealed copy; the
database is not touched, and whether the earlier URL still works is the
provider's: Neon's branch, role, and password, and an RDS instance's
generated password, are kept in the instance's Pulumi state, so creating
again normally returns the same URL and the application keeps working. If
it does not (the provider replaced a password or endpoint, or the state
was lost), the deployed application may fail to connect until it is
deployed again.

Creating and deleting run as worker jobs. A job runs `telos resource create`
or `telos resource destroy` from Telos's own source, which
`telos console install` and `telos console upgrade` upload to the workspace
bucket at `tools/telos.tgz`, so it needs no repository. The upload is skipped
when the console is not installed from the Telos repository, and resource
jobs then cannot run. One instance has at most one job in flight. Resource
jobs of one project run side by side, wait for a running deploy of that
project, and a deploy waits for them: for any running, and for a queued one
that creates or records a database (`projectsWithActiveResourceJobs`), so a
deploy asked for while a database it needs is being made starts once it is,
and checks its readiness again then.

A Neon job runs in a second CodeBuild project, `telos-executor-<project>-light`,
on Lambda compute: it starts in seconds and stops after 15 minutes. An AWS
RDS job can take most of that, so it runs in the project's standard build
environment. The canvas asks the worker to run as soon as a job is
queued and while one is in flight, so a job does not wait for the next
scheduled pass.

An external database, one you already run, is recorded, given a new URL,
and forgotten by resource jobs too (`adopt`, `replace`, `forget`), in the
same queue: one job per instance whatever its work, so adding an external
database and creating one of the same name have one winner, and none runs
while a deploy of the project does. The request connects to the database
once to test the URL, unless told not to for a database only the
application can reach, so a wrong URL is said at once; the worker runs
where the request does, so it does not test again. The request then seals
the URL for the job under the project's `_resource-job-inputs` secrets, by
the job's id; the job names it and never holds it. Nothing is built: the
worker does the work itself, re-reading the record first. It refuses to
record a name that a database Telos created took in the meantime, a name
reserved for previews, or one someone else owns, and to record one for a
preview: an external database is only ever an environment's, which
`adoptExternalResource` itself refuses whoever calls it, `telos resource
create --on external` included. It refuses to forget a
database that `instanceDeletionProblems` says is in use now, such as by a
deploy that finished since the request. The worker seals the URL as a new generation of
the database's access before publishing the record that names it, so
a recording that fails leaves the previous record and URL as they were,
and forgetting removes only the URL the forgotten record named. An
outcome that is unknown is never treated as not having happened: when
the record write does not answer that it succeeded, the record is read
back, and the new access is removed only when another record is shown to
have won; a write that committed with its answer lost is recognised as
published, and a URL whose publication cannot be established is kept
for the hourly sweep. Likewise, when queueing the job fails, the queue
is read back: a job that was queued runs, and otherwise its sealed input
is kept for the sweep rather than removed while a job may need it. The
job's sealed input goes when the job finishes, either way; a job cut short runs again from it on the next pass,
and a URL left without a job is removed after an hour. The sweep (of
sealed inputs and of access generations no record names) runs on each
worker pass for every project with a resource job on record, and for the
workspace's other projects (each with an index entry, active or being
removed, or that the host holds records for, as a recovered project is)
twenty at a time, moving on each minute, so a project with no job on
record is swept too without one pass listing every project. Until the job runs
the canvas shows it as being added, changed, or removed; a failed
first recording shows why, with nothing to remove, and is tried again by
entering the URL. A replaced URL is used by the deployed application from
its next deploy, and nothing deploys it by itself (not even an environment
that deploys on push). Until then the canvas shows the new host
with the deployed application "using its earlier URL until deployed
again" (`deployedAccess: "earlier"` beside `inUse`), and the environment,
each preview that shares the database, and their pull requests say to
deploy again; such a preview cannot be approved. This comes from the
receipt: each deploy records the access generation each database was
given (`accessDrift` compares it with the record's). `deployedAccess` is
one of four states: `current` (the record names what the application was
given), `earlier` (replaced since), `uncertain` (the record is not ready:
provisioned again and that failed or is in progress, so what the
application reaches cannot be confirmed; the canvas says
"unconfirmed until ready and deployed again"), and `unknown` (no record on
file). Every state but `current` blocks approving a preview that uses the
database and shows as a problem until the target is deployed again.
Telos never deletes an external database, so the earlier URL keeps
working wherever it pointed; the workspace no longer holds it, which only
matters to Telos. Removing the resource forgets the URL and leaves the
database as it is. It is not copied to another environment, and every
preview uses it.

`telos resource create` and `telos resource destroy` still work directly
against the workspace, outside the queue, for a database Telos creates
and for an external one alike. Run by hand (not as a console job), each
refuses while the console's stored queues show a job queued or running on
the same instance, or a deploy of the project running
(`consoleWorkProblem`). That is a read, not an admission: the CLI does not
join the queue, so the console can queue work on the instance, or start a
deploy, right after it, and the CLI does not wait for or block either.
What does hold is the record: creating, deleting, recording, and
forgetting each claim the instance with a write conditional on the record
they checked, so a console job and the CLI that read the same record
cannot both go ahead, and the loser stops before changing anything, saying
the instance is being worked on elsewhere. Creating and deleting hold the
claim until they finish: one started while another's create or delete is
in flight is refused before any provider work, naming what is in flight,
and every later write is conditional on the record still carrying the
claim, so work that was taken over stops without writing. A console job
claims by its id and resumes its own claim when run again; it takes over
another job's only once the queue shows that job finished, failed, or
gone, and never the CLI's. The CLI takes over work in flight only with
`--take-over`, for work whose process has stopped. A deploy takes over only
an earlier deploy's work (`resumableByDeploy`): a preview deploy cut short
while it made the preview's own instance leaves it provisioning under its
claim, `resolveBindings` reads that as `to-resume`, the pre-deploy check
lets the retry through, and its deploy takes the claim over and finishes
the instance. A job's or the CLI's work in flight, one being removed, and any instance that is not the preview's own (its base
environment's, or one it shares) still stop the deploy as not ready. A deploy started meanwhile may
still read the access the CLI is creating, replacing, or forgetting,
or bind a database the CLI is about to delete.

Jobs and deploys reach a linked AWS account by assuming its
`telos-link-<name>` role, which the build role is allowed to do.

A project created without a repository has no application to read or
deploy. Its environments exist once they hold a resource. Connect a
repository in project settings to make it an application.

## The canvas

An environment's Overview, and a preview's, is a canvas (`web/src/pages/canvas`)
of one card per runtime, web app, and database resource, with a line from each
runtime to the database answering a name its modules declare, labelled with
that name. Which runtime uses which name comes from the latest requirements'
catalog (the live deploy's when none were read), by its layout; without one,
every runtime uses every name. A declared name no database here answers is a
dashed card of its own, with Add database on it. Each card says how it stands,
from the same status the console uses elsewhere.

What waits on the next deploy is worked out by comparing the settings now with
the live deploy (`pending.ts`): what each service ran on, from the settings a
console deploy was frozen with (`deployedTarget` in the application view; a
deploy not made by the console only shows a move of provider), and which
database answered each name (`deployed` on each binding). A service that is
new, leaving, or runs on something else is badged (New, Leaving, Edited) and
so is a database newly bound (New or Edited), unbound (Unbound: only its use
ends), or with a replaced URL; one a name was bound to although creating it
failed is listed too, saying that this blocks Deploy. The bar beside
Deploy lists each change in words ("application · memory 512 → 2048 MB",
"worker · Analytics: Analytics → Archive", once however many runtimes use the
name), links it to its card, and offers Revert where putting it back is well
defined (a binding, or what a service runs on of its own, its size included):
our answer to Railway's discarding of staged changes. A move of the
environment's own provider, connection, or region is listed once, on the
environment, naming the services that follow it, and is put back in its
settings. A line is drawn live only when the live deploy has that runtime
using that database for that name; any other is drawn as waiting on the next
deploy, and a database answering a name it did not at the live deploy is
badged (New when nothing deployed uses it yet, Edited when something does).
What blocks Deploy is said once, beside the page's Deploy (in the bar on a
phone, whose header has no room), from readiness's structured `issues` (a
name nothing answers, a database that failed or is being deleted, a missing
secret), as a link to where it is (`placeOf` in `blockers.ts`): the card it
is about, opened and panned into view (a name nothing answers has its dashed
card), or the Secrets or Settings tab, or Readiness; the bar links to the way
to fix it (Add, Open, Set it). While the only thing a
deploy would wait for is resource work, Deploy is offered and says when it
starts, naming everything it would wait for by the worker's own rule:
readiness's `waitsFor` (`heldBy` in `deploys/waiting.ts`), every job of the
project running or queued to make an instance, in any of its environments
("Starts when Analytics and Orders are ready", "Starts when Ledger in staging
is ready", "…and 2 more"), read again as readiness is. A create with a delete
queued behind it is waited for as work that ends, not as a database to be
ready ("Starts when work on Temp ends"). Beside Deploy the words wrap to two
lines at most, never cut mid-word; the whole is in its title and the drawer. Every Deploy asks first when a drawer holds unsaved
changes (Save and deploy, Deploy without them, or Cancel, with nothing
queued until one is chosen), and waits, saying so and linking to the
attempt, while a deploy of the environment is queued or running. Deploy
pressed on the canvas (its header or the bar) stays there, with a toast
linking to the attempt; Deploy on other pages goes to the attempt. While a
deploy is queued or running, the corner says how far it got (queued, and what
for; building; deploying resources) in place of readiness, and each part of
the application, and each database whose use it changes, says the same in
place of its own status, with a link to the attempt, and the bar says
"Deploying 3 changes…". The page has one owner of its deploy state
(`useEnvironmentDeploys.ts`): one look reads the environment's deploys and,
while the latest is on its way (and once more as it ends), its activity (its
phase and log, `deployActivity`), and the header, the corner, every card, the
bar, and the Deploy tab all show that one reading, so they never disagree; a
status the activity has got further with than the list (read after it) is
taken from it. While any deploy of the environment is queued or running, or
one just asked for here is not listed yet, it is read every 2 seconds,
whatever each reading says (a deploy queued for a minute is read thirty
times); otherwise every 5 on the Overview, so a deploy asked for elsewhere
(another tab, the CLI, a webhook) shows within one look. A deploy asked for
here says how it ended in a toast: "Deployed production", "Deploy of
production failed" with View log, or that it was cancelled, which takes
the place of its "Deploy of production queued" toast. Which attempt is
the latest is the registry's order (newest first; those asked for in the same
second in the order they were asked), never a timestamp they may share, and a
failed one counts against what is live when it is listed before the live
release's own attempt (`newerThanLive`). One an operator cancelled before it
built anything changed nothing and is no failure: what came before it stands
(`wasCancelled`). A database with work of its own in flight (being created, which a
queued deploy may wait for) keeps saying so until the deploy runs; the corner
says what it waits for, in the header's words ("Starts when Analytics and Orders are ready",
one formatter for both). A deploy that failed changed nothing live: it says so plainly on
the corner, and each card keeps its own status ("Healthy"), the cards whose
change it carried saying "Last deploy failed · View log" quietly in their
footer's place, so no card grows. What it carried is what was waiting when
the page first saw that attempt (queued here, seen on its way, or already
failed when the page opened), card by card, in words; a change made since
(a binding after the failure) is not its, and shows as waiting on the next
deploy with the card's own footer. When it ends the canvas reads
itself again, without a reload. A deploy's progress and log stay on the
canvas: a card's "Progress ›" and "View log ›", the header's and the bar's
"View progress", and the deploy toast's View open the environment's drawer
at its Deploy tab (`?card=environment&view=deploy`), which shows the latest
attempt, how far it got and what it waits for in one sentence ("Queued,
waiting for Analytics to finish creating.", `queuedSentence`), and its log
from the page's own reading (`DeploymentActivity` given `reading`; on the
Deployments page it reads its own), with "Open in Deployments ↗" for the
whole history. A database whose create failed
shows its build's log in its own drawer (`resourceJobLog`). A queued deploy says what it waits for
(`waitingFor` on each listed deploy, `deploys/waiting.ts`): a deploy of the
project running, the project's resource work, a deploy queued before it, or
the worker. Deployment readiness is read again at once after any edit of the
environment (a binding, what a service runs on, a database added or deleted),
and from the moment such an edit starts until a reading asked for after it
lands, both Deploy buttons say "Checking…" and wait (`settingsEdits.ts`).
The deploy endpoint itself refuses (`notReady`) what its run would certainly
fail on: the commit's requirements are read and a declared name has no
database, or its database failed, is being deleted, or is someone else's, or
a secret or connection is missing (`readinessIssues`, each with a `kind` the
pages word, beside the prose). A database the console's own queued or running
job is still making is not refused: the run waits for the job, as above, and
checks again before it builds, failing then if making it failed; Deploy says
it starts when that database is ready. With requirements not read yet, or
readiness that cannot be read, the deploy is queued and its run checks. A
Deploy asked for again while an identical one (same commit and settings) is
queued is that one, and Deploy waits, saying so, while a deploy of the
environment is queued or running. A corner
summary shows the release and readiness and opens the environment's own
drawer, and under it one short line per thing needing attention (a failing
health check, a preview's problems, missing secrets), with the details in that
drawer.

Clicking anywhere on a card (its footer too), tapping it, or Enter on it, opens its drawer over the right of the canvas,
named in the address (`?card=database:Shop&view=bindings`), so it can be
linked to. Opening one from the canvas adds a history entry (Back closes it);
opening another while one is open reuses that entry; closing goes back over
it, so Back afterwards leaves the page rather than reopening the drawer. A
form in a drawer with unsaved changes (what a service runs on, edited in its
own tab) keeps the drawer open on Escape in its fields and asks before
anything closes or replaces it, and before every way off the page: a link in
the console, Back and Forward (the address is put back while it asks), and
reloading or closing the tab (`useLeaveGuard` in `router.ts`).

Add (Ctrl K or ⌘ K, wherever Add shows: not on a pull request's canvas) lists what can be
created: first a database for each declared name nothing answers, then
databases, and, while an environment has no databases but another has, a
copy of that environment's set, listing what it will create (also offered in
a line under the summary). Right-clicking the empty canvas offers Add
database here, Auto layout, and Fit view. On a preview, Add says databases
are added on its base and links to the base's canvas with Add open (`?add=1`).

Which database answers a name changes in one way everywhere: dragging a line
from a runtime (its right edge, shown on hover) and letting go anywhere on a
database, a line's ×, the Databases tab of a runtime's drawer, or a
database's Bindings tab (one Move… menu per name it answers, and a menu of
the other names it could answer with what answers each today; choices that
would be refused are listed, and say why). While a line is drawn, databases
that can take it light up and the rest dim; one that would then answer two
declared names (refused when saved, see `databaseBindingProblems`) says so on
hover and, let go over, offers to send the other name back to the database of
its own name when that works, and otherwise says nothing more (an expected
refusal is not an error). A database being deleted, to be deleted once
created, whose delete failed, or an external one never added takes no new
name, by the same rule the server applies (`targetRefusal` in `bindings.ts`,
`putBindings`), in a line, a drawer's list, or a menu. One whose create
failed can take one, as the server allows, and is offered with a warning
that binding to it blocks the next deploy (`targetWarning`). A change is drawn at
once, saved alone (nothing else can change bindings until it lands), put back
if refused, and its toast has Undo.

Every save the canvas makes to the settings (a binding, what a service runs
on, Revert, Discard all, Undo and Redo of any of them, what previews get)
names one settings revision, held in one place (`revision.ts`): each save's
answer moves it on, and a reading of the settings counts only when no save
started or ended after it was asked for, so no sequence of the canvas's own
edits is refused as stale. When someone else saved meanwhile, the edit is
made again on theirs if it still applies (the names it changes are answered
as they were; the service runs on what it did), and otherwise a toast offers
Reload settings, which reads them again and keeps the history. Pointing at a line or its label (or focus on its ×) lights it and its two cards and
fades the rest, and only then shows the label's ×; the highlight is worked
out from what points at the line now (`useLineView.ts`), so it ends when the
pointer and focus leave, when the line goes or reaches another card (unbound,
or put back by Ctrl Z), on Escape, and on a click on the empty canvas. A line
unbound from the keyboard gives focus to the runtime it left; an open card's lines stand
out. Labels sit along their own line, towards the card answering it, clear
of other lines and labels, and lines that share a card leave and reach it
apart (`lines.ts`).
What each preview gets for a database is chosen the same way, at once, with
Undo.

The canvas keeps one history (`undo.ts`): card moves, binding changes,
saves of what a service runs on (its form and Revert), and databases added
alike are undone with
Ctrl Z or ⌘ Z and done again with Shift, or with the Undo and Redo buttons,
which say what they would undo ("Undo bind worker → Archive", "Undo add
Temp", "Undo move Shop"); a toast's
Undo undoes its own entry (first undoing, newest first, any later step
involving a database it involves: a bind to a database added goes before the
add), and the toast goes once that step is undone some other way. Undo and
redo toasts say what they leave ("Undid: memory back to 1024 MB
(application)") and replace each other; at most two toasts about a page show
at once (on a canvas, the room kept for them), the newest.
Undoing an add takes the database back with nothing typed, since it is seconds
old: a create not yet begun is cancelled, one under way is deleted once
created (the delete waits behind it); once created it may hold data, so
Undo says to delete it from its menu, takes the step off the history, and
undoes nothing older instead. Redo adds it again with the same choices, or
keeps it while its delete still waits (`useAddSteps.ts`). An add's "Creating …"
toast gives way to one saying so if creating it fails. Deleting (name
typed, data gone) is no step: its toast says it cannot be undone, and every
step involving that database leaves the history. Undoing a binding saves it again through the same one-at-a-time
save; presses made while one is saved wait their turn. The keys work with
focus on the canvas or in its drawer, not in a field (whose own undo applies)
or while a dialog is open. The list of changes has Discard all ("Discarded 2 changes on application",
"Discarded 3 changes: application memory, worker → Archive, …": a couple of
words per change, `discardWords`), which puts
back every change it can as one step, saying which it cannot; Revert on a
binding nothing deployed had sends the name back to its own database. The
history lasts the visit.

Deleting is in a database's drawer, under Settings, or its card's menu
(right-click or ⋯), and asks for its name; a database the deployed
application uses, or that a name is bound to for the next deploy, says so
and leads to its bindings instead (the server refuses both), one answering
its own name for the next deploy says that name will go unanswered, and one
being deleted says so. One whose create failed never held anything: a plain
confirm, saying so. One still being created offers Cancel creation while
its job has not started its build (asked in place until answered, and said
in a toast once done), and after that Delete, which queues the
delete behind the create (`enqueueResourceJob` with `afterCreate`; the worker
claims a job on an instance only while no other job on it runs): the card
says it is deleted once created, Keep it cancels the waiting delete, and a
create that made nothing leaves the delete nothing to do. A name can be bound to a database still
being created (readiness then holds the deploy until it is ready, or names
it if creating it failed), never to one being deleted. A failed create
retried (Retry) is being created again from the moment it is asked for:
while its job is queued or running, readiness says it is being created and
waited for, never that it could not be created (the job supersedes the
failure, `readinessIssues`), and readiness is read again at once after Retry
as after every action on a database (add, copy, delete, Cancel creation,
Keep it, a new URL). A project with no application has no Bindings tab and no
talk of declared names.

A card's place is given once and then kept (`arrange` in `layout.ts`,
applied by `usePlacement.ts`). The first time a canvas is seen in a layout
(wide or narrow, kept apart), the automatic layout runs once and every place
it gives is saved; afterwards nothing moves by itself, at any window size,
across reloads and visits. A card new to the canvas (added here, in another
tab, or from the CLI) takes a free slot found from the places saved, and that
slot is saved: a database a runtime uses goes beside that runtime, in its row
band, in the nearest column with room; one nothing uses, the first free slot
of the database columns, column by column; a service, the first free slot of
the services' column. A database added for a declared name takes that name's
dashed card's place (and a deleted database's name, its card's), one added
with Add database here the spot asked for. A card removed frees its slot (one
that comes back while its slot is free gets it back); a binding changed moves
nothing. Only Auto layout and Reset lay the canvas out again (saved, and
undone as one step). The automatic layout depends on the cards alone, never
on the window: services in the first column, then databases in columns of a
fixed number of rows chosen for about a 16:10 whole (`rowsFor`, 3 to 8 rows),
those a runtime uses first, each in the column nearest its runtimes and in
their row band, those nothing uses filling the slots after; on a narrow
screen, one column. A card arriving takes a free slot inside the layout,
one that shows whole in the view now first (`freeSlot`'s `visible`), as
it stands before the layout grows a row or a column. A card let go on top of another snaps to a free slot of
that card's grid (its column, a row away, or the next column). Places, the
view last left, and whether lines are hidden are kept per project and
environment in the browser's `localStorage` only (`saved.ts`, version 3): the
console has no database, and a browser that refuses storage just lays the
canvas out again. A canvas kept in version 2, which kept only places chosen
by hand, is read once: those places are kept as they were, the rest laid out
once around them, and all of it saved in version 3 (its view is not put
back). Every line is drawn one way, right-angled with rounded corners
(`routeCorners` in `lines.ts`): out of its runtime, along the corridor
between the columns, into the card it reaches, and round any card in its way
along the gap between two rows; lines sharing a stretch of corridor each run
in a lane of their own a few pixels apart, and lines sharing a card leave
and reach it a few pixels apart, so two lines share no pixels but where
they cross, at a right angle. Labels sit on no card, and a label of a line
in view is kept whole inside the canvas, clear of the credit (and on a phone
of the row along the bottom), towards the end that shows, nudged in along
its line rather than cut; labels keep off the controls, the credit, and the
cards' handles as they keep off cards. A line between two cards in a row is
straight, and the line being drawn is right-angled like the rest.

The view follows one policy (`viewport.ts`, applied by `useViewport.ts`): the
canvas never changes zoom by itself after its first paint; only the person
(wheel, pinch, + and −) and explicit commands (Fit, Auto layout, Reset) do.
The first paint fits every card into the free area (the canvas less the
summary, with room for one more line of it, Add, the controls, the bar of
changes, and the credit, as a plain visit has it: a drawer open on load, a
deep link reached by Back too, counts for nothing, and its card is then
brought beside the drawer by the least pan) at no less than a readable
zoom, 0.85 (a card's 14.25 px title at 12 px), and, when they do not all
fit, uses that zoom from the content's top left, panned by the least amount
that shows the card blocking Deploy (or else the first change waiting on a
deploy) on a wide screen; a returning visit gets the view it left back,
unless no card would show in it. The view kept for the next visit is always
the person's own, never one panned for a drawer: the view less any automatic
pan a drawer still has outstanding (`baseView`), saved as a move ends, as
the page is left (`pagehide`), and as the canvas goes (another tab, another
environment, the other width). While the bar of changes
shows (and only then), the canvas fades out on a shelf just above it, so a card cut by the
bottom of the view is cut there rather than shown in pieces under the bar. Opening a card pans by
the least amount that brings it whole into the free area beside its drawer,
and so does a card arriving that was asked for here (added, or done again);
closing the drawer pans back by just as much, so opening and closing moves
nothing, unless the view was moved by hand meanwhile (then it stays), and
then only as far as shows a card that arrived meanwhile, and the card the
last action asked for (added, an add undone or done again, Keep it) whole
in the free area, by the least pan (never a zoom). A card that arrives
from elsewhere (another tab, the CLI) takes its slot without moving the view,
lit a moment; one that arrived while a drawer was open and would be cut by
the edge once it closes is brought whole into view by the least pan, unless
the view was moved by hand. Dialogs, menus, a card going, a deploy finishing, and polling
move nothing. A resize works the automatic view out
again only while the view is still exactly it. Auto layout keeps the rule
that set the view while the view is still exactly what it left (after a Fit,
everything stays in view); after a move by hand it keeps the zoom and pans by
the least amount that brings the layout's top left card in. Reset shows the
automatic view. Panning stops short of losing the cards (most of a screen
past them). Fit (its button, 0 or 1, the
canvas's menu) shows every card in the free area, below the readable zoom if
need be. Whenever a card sits under the summary (once the canvas is moved),
it folds to one pill, whole again on hover or focus; the pill says the most
important thing now, in its tone: a deploy that failed, one building or
deploying, one queued, not ready, or live. On a
phone or a touch screen cards are not dragged: a swipe that starts on one
pans, a tap opens it, a pinch zooms, and Auto layout places them. An address
naming a card that is not there (deleted, or a stale link) leaves the address,
with a toast ("Nothing called X on this canvas") unless it was just deleted
here, and one naming a tab the drawer does not have drops it. With the canvas focused,
+ and − zoom (each press counts, however quick) and 0 or 1 fits. On a narrow screen a band along the top of the
canvas holds the summary's pill and Add, and a card panned up passes under
it, so Add never sits over a card's ⋯. On a narrow screen cards sit in one column,
fitted to its width at a size that can be read and panned down to the rest
(its Fit is the same), lines run out along its right, the controls (without + and −: a pinch zooms)
and the bar of changes share one row along the bottom, the bar shown
whenever Deploy cannot run (changes or not) with the reason wrapped beside
it and whole in its list, which opens as a sheet that a tap outside shuts
(and does nothing else). Keyboard hints are not
shown on a touch screen, and say ⌘ on a Mac.
Toasts about one environment sit at the top of its canvas, clear of an open
drawer and the bar, in room the canvas keeps free for two of them (so in an
automatic view a toast covers no card), each at most two short lines (the
details are in the list of changes), and go when you leave it. A change says
"Applies on the next deploy" only while it does (not once it is back as
deployed). A line's × takes a click 24 px across or more at any zoom, and the drawer
sits flush with the canvas's right edge, so nothing of the canvas shows to
its right. Escape closes an open drawer wherever focus is (the page itself
too), unless a dialog or menu is open or the key was pressed in a field of
its own; Cancel in a form gives focus back to what opened it, Keep editing
in the discard prompt to the field being edited (not the link that asked), Change in Runs
on puts it in the form's first field, and Undo and Redo leave it where it
was. Focus never falls to the page: an action that takes its own button
away (Revert, Discard all, Keep it, Cancel creation, Retry) leaves it in the list
(Revert: on the item that took the reverted one's place, else the one before;
the bar's toggle once no item is left), the bar, or the drawer
(`useFocusRescue.ts`, which counts a button disabled under focus as taken
away even when it is enabled again a moment later), anything else on the
canvas leaves it on the canvas, the header's Deploy leaves it on View
progress beside it, and a menu or drawer closed gives it back to what opened
it, or the canvas when that went. A save made by "Save and deploy" says it is
included in the queued deploy, without Undo.

The canvas keeps itself current, without a reload (`live.ts`): while the
page is seen it looks again every five seconds (the application and the
environment's databases and bindings, `useCanvasReads`; the deploys and
readiness, on the page), and at once when the tab is shown again, the
window focused, or the network back; a hidden tab asks nothing. Work in
flight is followed as before, faster (a database's job, every 5 seconds; a
deploy, every 2).
The settings are read again only when the application's reading carries a
newer settings revision. A reading that says the same keeps what is drawn
(`useLoad`'s `kept`), so nothing redraws, and a failed look keeps the last
good reading for the next look to retry. A local edit always wins: nothing
is read while one is being saved, a reading asked for before a save never
puts an older revision back (`revision.ts`), and a form with unsaved
changes keeps the settings it was made from (only databases and bindings
are read meanwhile; its save meets someone else's on the usual conflict
path). A card that arrives takes a free slot without moving the view; one
deleted elsewhere goes, and whatever was open about it closes with it, saying
so once ("Orders was deleted elsewhere"): its drawer, its menu (right-click
or ⋯), the choice of name a line to it offered, its delete, in-use or
change-URL dialog, a line being drawn when it went; the steps involving it
leave the history. An action against a database (Delete, Retry, Cancel
creation, Keep it, a new URL) first reads whether it is still here, so one
already gone is handled the same quiet way, with no request refused. Idle, a
canvas asks about 48 times a minute (four small reads every five seconds).
It also reads itself again when a deploy finishes or requirements are read
again, keeping the view, the open drawer, and undo. It loads on first use, apart from the rest of the
console, behind a dotted skeleton of ghost cards. The old `/resources`
address of an environment or preview opens its canvas. An address naming an
environment the project does not have, nor a preview of that name, says so
with a link to the project, and draws no canvas; a project holding resources
only names a new environment by opening its canvas with Add (`?add=1`), since
it exists once it holds its first resource.

## Pointing a project at another source

A project's repository and directory can be changed in its settings. That
is a change of source, not a rename: what was made from the old source
keeps it. The response to saving says so (`sourceChange`), with the
previews left on the old source.

- Environments deploy the new source as a new request: one that deploys
  on push does so on the next worker pass, even at the same commit and
  settings; others on their next deploy. Deploying the same source again
  is still queued once.
- A pull request deploys only to a preview made from its own source. A
  preview made from the old one (even of the same number) takes no deploy
  of the new source, and says so on its page and in the worker's result.
  It is removed when it expires, when its own pull request closes in the
  repository it was made from, or with **Remove preview**, each time with
  its own source. The new source's pull request gets a preview once it is
  gone.
- Rollback offers the old source's deploys as other choices: two deploys
  are the same choice only with the same repository, directory, commit,
  and settings.

- Automatic deploys (of a push, or of a pull request) already queued from
  the old source do not start: when the worker comes to start one, it
  fails in phase `configuration`, saying the project now deploys another
  source, and nothing is built. The new source's own deploys are queued
  on the next pass. The response to saving says how many were queued.
  A deploy or removal asked for by hand (a retry, a rollback, **Remove
  preview**) runs the source it names, and a preview's removal always
  runs with the preview's own source.
- Whether a deploy may go to a preview (its base, a repair block, and its
  source) is checked when the deploy is queued and again just before its
  build starts, since the preview's record is written by its first
  deploy's build: a deploy queued before that record existed, from
  another source, fails in phase `configuration` with nothing built. The
  control plane checks the same before anything is bound or built, so of
  two first deploys of one preview from two sources, one makes the
  preview and the other changes nothing. A run that failed before any
  build is never what a preview is removed with.

The rule is the simplest consistent one: saving is never refused, nothing
is rewritten, and nothing made from one source is ever taken for
another's. Approvals already required the project's current repository
and directory.

## Environments and projects: existing and removing

One rule, `environmentsOf` in `registry/features/projects/ownership.ts`,
says which environments a project has; the environment list, the route
resolver, creating a resource, and removing configuration all use it. An
environment exists while any of these holds:

- its configuration declares it (in whichever document version is stored);
- an application is deployed there (it has a current receipt whose target
  is that environment; a preview's receipt is the preview's, even one a
  removal cut short left without its record);
- it holds a resource instance, or resource work for it is queued or
  running;
- it has previews;
- a deploy of it did not complete and nothing has resolved that since (an
  outstanding deployment footprint): it may have put an application up
  without a receipt.

A name with a preview record is never an environment unless the
configuration declares it. A configuration that does declare one (stored
before environment names were checked against previews) is refused at deploy,
before anything changes, until the preview is removed or the environment is
renamed; removing that name removes the preview. In the other direction,
a preview is not created under the name of an environment on the host,
declared or not: its first deploy is refused before anything changes while
a receipt or resource instance of that name is an environment's.

Removing an environment's configuration requires that nothing else hold it:
no deployed application, no deploy of it that did not complete (deploy it
again successfully, or tear it down), no resource instances and no resource work in
flight for it or its previews, no previews, and no deploy of the project
queued or running. Removing a project (forgetting it) requires that it own
nothing: no environment by the rule above, so also no configured one; no
preview; no resource instance anywhere, a preview's left without its record
included; and no deploy, resource job, or requirements reading in flight.
Whether an application was ever deployed does not decide it.

A project's identity is its name, with no incarnation, so forgetting one
also removes what the console keeps of it under that name: its finished
runs (not archived), its archived history, its approvals
(`approvals/<project>:<number>`), its rollback records
(`rollbacks/<project>:<environment>`), its recorded requirements and
finished inspections, and any footprint still stored. A project made again
under the name then reads none of it: no failure of the old one is worked
out as a footprint, no delivery of it keeps a push or pull request from
deploying, nothing of it is live to roll back to or retry, and none of its
approvals holds. What stays is what someone configured, not evidence of
what ran: its settings document (which, for it to be forgotten, configures
no environment) and its secrets, which the project made again is set up
with.
Forgetting is a lifecycle transition on the project's entry in the
project index (`ProjectLifecycle`: `active`, or `forgetting` since when),
not the entry's removal:

1. What the project owns is checked, and only if it owns nothing is its
   entry changed to `forgetting`, by compare-and-set on the index (a name
   with no entry, holding only what an earlier project left, gets one).
   From then the name is reserved: creating a project of it is refused
   (409, "being removed"), and no new work is admitted for it. Every
   admission refuses it with a 409: a deploy run (`submit`, so every deploy,
   removal, retry, rollback and pull request deploy), a resource job (and
   an external database's sealed input is not even written), a settings
   save (`saveSettings`, so settings, bindings and environments), reading
   requirements by hand or for a retry, approving a preview, ending a
   rollback, and pointing the project at a repository (refused atomically
   in the index write too). Its pushes and pull requests reach nothing: the
   worker does not reconcile it, and a repository's projects leave it out.
   The CLI's `telos resource` refuses to work on its instances (it reads
   the index as it reads the console's queues: `consoleWorkProblem`), and
   `telos setup` refuses to record it again.
2. What it owns is checked again: work admitted by a request that read the
   entry as active before the transition puts it back as active, and the
   removal is refused with what it owns.
3. What the console kept of it is removed, in an order where each step can
   be repeated and nothing is removed before what names it: approvals and
   rollback records (which name runs); finished inspections and recorded
   requirements; finished runs, then archived history (compacting the run
   queue moves runs into history, so history goes after; and no failed
   attempt is left on record without the run that settled it, so no read in
   between works out a footprint the old project did not have); stored
   footprints, last.
4. The entry is removed, which frees the name, by a compare-and-set that
   checks once more that the project owns nothing; if it does, the entry
   goes back to active instead.

A forget cut short anywhere after step 1 leaves the entry `forgetting`:
the project is listed as being removed (never as one recovered from what
it owns), removing it again resumes the removal, and so does the worker on
its next pass, so it finishes without anyone asking. A resumed forget
checks what the project owns first, apart from stored footprints (which
only the clean-up's own partial state could add, and which its last step
removes); if it owns something after all (work the CLI did meanwhile, say),
the entry goes back to active and the project is listed as usual. The name
is released only once every step has run. A name left holding what a
console from before this lifecycle left of a forget cut short (no entry,
nothing owned) is forgotten the same way, reserved, when a project is
created under it, before it is recorded. A stored entry with no lifecycle
is active; an active entry is stored without one, as before.

Both checks run on one inventory of the project, as late as the stores
allow: the configuration check just before the conditional write of the
document, and the project check before and after the compare-and-set that
marks it, and again in the one that releases its name. Neither takes the
worker lease. What remains of the race: a console request that read the
entry as active before it was marked, and writes its work after the last
check, is not refused (every admission reads the index just before it
writes, so the window is that read-to-write); the CLI reads the index once
before it writes, with the same window. It is never lost track of: the
project list also finds projects without a record from what they still own
(resource instances, preview records, current receipts, a configuration
that declares an environment, queued or running deploys and resource
jobs), so such a project reappears, and an environment with work or
resources is still listed without its configuration.

## Connections: removing one

A connection is removed in Connections (`DELETE /connections/:id`), by
tearing down a linked AWS account's stack
(`POST /connections/:id/teardown`), or, on a workspace on this machine,
with `telos connection unset`. All three ask one rule and refuse, listing
what still depends on the connection, while any of these holds:

- a resource instance was made through it: its recorded provider spec names
  it, or names no connection and the connection is its provider's default
  (the unqualified id, such as `neon`);
- a configured environment's provider, DNS, or a service's placement uses
  it the same way, in the stored settings document;
- a resource job queued or running creates an instance through it, or a
  deploy queued or running has frozen settings that use it for its
  environment (or, for a preview, its base);
- a preview's removal would run with kept frozen settings that use it for
  the preview's base, so removing the connection would leave the preview
  removable only by hand;
- for GitHub, a project has a repository.

The rule's records half is `connectionRemovalProblems` in the control plane
(`@telos/control-plane/ownership`), which the CLI asks as it is; the
console's `connectionRemovalProblems` in
`registry/features/projects/ownership.ts` adds the preview removals. Run
inputs kept only for rollback do not count: a rollback whose settings name
a connection that no longer exists fails before anything changes.
A console job reads connections only for the environment its target
needs (an environment's own, or a preview's base): the other environments
of its frozen settings are kept by name and settings alone, never
materialized, so a connection only they use is not a dependency of the job
and its removal does not stop it. Nothing a job does reads another
environment's providers: a preview's DNS and shared ingress come from its
base's entry and its base's receipt.
Resolution is by exact id, so removing `neon` while `neon:work` exists
never re-points what used `neon` at the other account: it is refused while
anything resolves to `neon`. Receipts do not say which connection realized
a stage, so they are not consulted. Teardown is refused before anything is
deleted in the other account.

Replacing a connection's credential under the same id is not a removal and
is always allowed, for an unusable record too, so one in use can be
repaired. An unusable record with dependents is refused removal like any
other.

The check is a read followed by an unconditional delete: the secret store
has a compare-and-set for writing a value but no conditional delete, and
removal takes no worker lease. As with removing a project, work admitted
by a request that read the connection before the delete, and recorded
after the check, is not refused; it fails when it next needs the
connection, saying it is not connected.

## Deployment lifecycle

EventBridge invokes the console worker every minute. The invocation supplies a
secret-backed internal request; anonymous HTTP requests cannot run it. A signed-in
user can also request a sync. Read endpoints never start or advance builds.

The worker compares current GitHub state with durable requests, so missed,
duplicate, and out-of-order webhook notifications do not decide what gets
deployed. GitHub webhooks register App installation metadata and authenticate
notifications; polling drives deployment reconciliation.

An atomic workspace lease serializes workers. One definition
(`WORKER_PASS` in `telos/platform`) sets the worker Lambda's timeout
(120 s) and the lease (180 s), checked where the console's infrastructure
is defined to outlast the timeout by a margin, so a pass is stopped before
another can take the lease; a pass claims no new deploy or resource job
after 90 s. The lease is not renewed and carries no fencing token: the
exclusion between a project's deploys and resource jobs is a read of one
queue before a compare-and-set of the other, which holds only while
passes do not overlap. Were it ever violated, records stay sound: an
instance's create or removal writes only while the record carries its
claim, and a preview's record is written only over the record read.
Atomic run updates claim work,
and deployments run one at a time per project, including shared
preview resources, and not while a resource job of that project is running.
CodeBuild downloads the exact commit, installs dependencies,
runs `telos test`, and deploys with the saved configuration snapshot. The
snapshot also carries what the run does and to which target (the
environment, or the preview and its base), as resolved when the run was
requested; the command names only the stage. The worker deploys or removes
exactly that target, checked against the records, and refuses before
anything changes when they say otherwise: a run for an environment whose
name a preview record has, or for a preview whose name the configuration
declares as an environment with no preview record of it. A snapshot
without its action and target is refused before anything changes. The
deploy creates no database: it connects to the bound resources, runs
migrations, and deploys runtimes and web apps. A preview's first deploy
writes its preview record, then creates its own instance of each bound
resource, so a first deploy that fails still leaves a preview that expires
and is removed with its instances. Repository
hosted configuration cannot override that snapshot. Of the snapshot's
document, the worker materializes only the environment the target needs
(an environment's own, or a preview's base): its providers are made and its
connections read. Every other environment is kept by name and settings
alone, for classifying names and refusing collisions, and the whole
document is still checked against the snapshot's revision. So a deploy,
retry, rollback, or removal does not fail on a connection that only an
unrelated environment of its frozen settings named and that has since been
removed; one its target needs still stops it before anything changes,
saying which. Provider credentials and
application secrets are resolved from the workspace at execution time; their
plaintext values are not copied into the snapshot.

### Deployment footprints

Applying a stage's infrastructure and publishing its receipt are separate
steps, and a deploy that fails between or within them may have changed
what runs there. So before the deploy changes any of the application's
infrastructure (after its bindings are resolved, before its stack is
updated) it writes a deployment footprint: its target, its attempt (the
run's id), and the exact resource instances it hands the application. The
footprint is kept through a failed update, a process that stops, and a
receipt that is never published. A stored footprint is only ever
discarded by (a) a later deploy of its target that completes, publishing
its receipt (which removes the footprints of that attempt and every
earlier one), or (b) a removal of its target that tears the target's stack
down and completes. Never by age, and never because other records of the
target (its preview record, receipt, or instances) are missing. A provider
that realizes the whole stage (`local`) holds no instances and writes none.

While a footprint is outstanding (no receipt of the target was written
after it, nor by its own attempt):

- every instance it names is protected from deletion, alongside those the
  current receipts use and those previews are recorded to share, with a
  refusal that says a deploy of that target did not complete and to deploy
  it again successfully or remove it;
- its target still holds what it may have put up: the environment exists
  and its configuration cannot be removed until it is torn down or deployed
  successfully, and a project holding one is not removed;
- what is live there is uncertain (`liveState` beside `liveDeploy`): the
  environment's and the preview's views show it as a problem, and a pull
  request's preview cannot be approved. A deploy that completes, a
  rollback included, resolves it.

`liveState` also says which databases the live deploy was given an access
the records cannot vouch for (`accessProblems`: `earlier`, replaced
since; `uncertain`, its record not ready; `unknown`, its instance no
longer on record), with the same consequences for its views and approval,
resolved the same way: by deploying the target again (once the instance is
ready, for `uncertain`).

An environment whose only deploys did not complete can be torn down
(Destroy environment): the teardown runs with the frozen settings of the
run its footprint names. A console removal of a stage with no receipt and
no stored footprint (and, for a preview, no record or instances) succeeds
with nothing to do (`removalSubject` in the control plane, which alone
completes a removal: `telos destroy` only shows what is there and asks);
named by hand with the CLI, a stage that is not there is still an error. The run behind each environment's newest outstanding
footprint is kept in the run store, past the newest hundred, for as long
as that footprint is stored, so this removal keeps its inputs.

A removal writes its own footprint before it tears anything down, marked
`removal` and naming the instances the target's receipt used: one that
fails or is cut short leaves those instances protected and what runs
there uncertain, shown as a problem on the target, until a removal or a
deploy of the target completes. A removal that tore everything down but
cannot retire its footprints (tried twice) fails, saying to remove the
stage again, so a removal that ends cleanly leaves no footprint behind. A
preview left with only a footprint (a removal that could not retire it, or
a build that outlived its run and applied after the preview was removed)
is still there: its footprint keeps what it names protected and stays a
problem, the preview is listed under its base as made by hand and expired
(read from its newest footprint), and Remove preview removes it with the
inputs of its newest run on record, else the operator's (`operatorRemoval`),
tearing its stack down (an empty or missing one is destroyed as nothing)
before retiring the footprint. A deploy that failed before it bound
anything (in its tests, its build, or its bindings) wrote none, handed
nothing over, and counts for nothing.

Every host reads a stored footprint through one reader (`decodeFootprint`);
one whose target, attempt, time, or instances cannot be read is reported,
failing the read, rather than dropped. Whether a receipt was written after
a footprint (`footprintOutstanding`) compares the two times, both the
workers' own clocks, which is safe while they agree to within the gap
between two runs of a project, which never overlap.

The worker runs the application's own Telos at the deployed commit, so the
console requires that Telos to speak its worker protocol: reading a
commit's requirements (`catalog --record`, which every console deploy does
before its build starts) records it beside the catalog (`protocol`,
`WORKER_PROTOCOL`), and a commit whose Telos records another, or none, is
refused, saying the repository's Telos version is too old.

Retries reuse the original inputs, and repeat only the latest attempt: a run
can be retried only while it is the newest run of its target (and a removal
only when it failed). A retry never makes an earlier deploy live again: an
earlier successful deploy of an environment is refused with a pointer to
rolling back to it (see Rollback), and an earlier deploy of a preview with a
pointer to Request preview. The deploy list returns `retryable` (and, when
not, `retryRefusal`) per run from the same rule, and offers Retry only where
it holds. New deployments use current inputs. Successful
deploys must produce a receipt with the same run ID.

A run records that it asked for its build (`startRequestedAt`) before it
asks CodeBuild. From then until the build's id is on record a build may
exist that nothing records (a lost StartBuild response, or a worker
stopped before saving the answer), and one rule holds for deploy runs,
resource jobs, and requirement inspections alike: the work stays running,
holding its project, and ends only on evidence about that build. Each
pass looks for it by the work's id (`TELOS_JOB`) before anything that can
fail (a GitHub token, the archive, the executor): found, the build is
tracked and its own outcome settles the work; shown not to exist (every
build of the project's CodeBuild projects since the work began was looked
at, at least a minute after it was asked for, and none was its), the work
starts afresh, checked as any start is. Otherwise it stays recovering and
says why; no error fails it, and a refusal of a later start request says
nothing about the earlier one. Only a refusal of the one request
unaccounted for fails it as having started nothing, and only the
executor's own answer to that request is read as one (`askForBuild`):
the CodeBuild adapter answers `refused` for a 4xx before StartBuild was
sent, or from StartBuild's one attempt, never after an SDK retry (an
earlier attempt may have been accepted) nor for an idempotency-token
mismatch; anything else is unknown. Saving what it answered is apart
(`recordAnswer`): a 4xx from storage while saving a started build's id
is never read as a refusal, and the work stays running with
`startRequestedAt`, holding its project, until the next pass finds the
build by its id and records it. A deploy whose build
can never be found is ended by an operator with Mark as failed (`POST
/projects/:project/deploys/:id/fail`), which releases the project and
records the run as forced: it keeps `startRequestedAt`, so it counts as a
failure that may have built (it is never read as having changed nothing,
`failedBeforeBuild`). Since that releases the project while its build may
still be running, stop the build in CodeBuild first if it might be. A build
that outlives its run re-checks just before it applies or tears down
(`assertAttemptCurrent`) and stops, changing nothing, if a later deploy or
removal of the target completed meanwhile; but one already past that check
can still apply after a later deploy. Its receipt is then refused as
superseded, and before failing it writes its footprint again, timed after
the receipt now current: the records show that receipt with this
attempt's footprint outstanding, so what runs there reads as uncertain
(and a preview there cannot be approved) until the target is deployed
again or removed; a preview whose record a removal deleted meanwhile is
listed by that footprint, for Remove preview. A removal that tore down and
then finds its receipt or preview record superseded does the same with its
own footprint.

Who ends work in flight, by one rule for deploy runs, resource jobs, and
requirement inspections (`operatorEnd`, `endByOperator`):

- **Before the executor is asked** (queued, or running with neither a
  build nor `startRequestedAt`: reading requirements, checking settings,
  or waiting to be started), the work has built nothing. Besides failing
  on its own (a refusal, a problem with its settings or source, an
  inspection that fails, or an inspection's start that keeps failing for
  ten minutes), an operator may cancel it: it is recorded failed where it
  stopped (a run's phase), not forced, and reads as having changed nothing
  (`failedBeforeBuild`). The worker writes `startRequestedAt` only while
  the work is still running and has asked for nothing, as a
  compare-and-set, so a cancel and an ask never both happen.
- **Asked, no build on record**: only evidence about the build ends it
  (found and finished, or shown not to exist), or, once the worker says it
  is recovering (its build can be neither found nor shown not to exist), an
  operator forcing it to fail: recorded `forced`, keeping
  `startRequestedAt`, counted as possibly built.
- **Building**: it ends only with its build. While its build's status
  cannot be read (revoked credentials, a deleted build project), it keeps
  holding its project, with no forced exit: it may still be changing
  things. The last error reading it, and since when it has not been
  readable, are recorded on it (`unreadable`) and shown as its error on the
  deploy, resource job, or reading of requirements, so an operator can see
  why it is stuck and restore the access; once read again, they are
  cleared.

Running work is decoded into these three positions on read (`NotAsked`,
`Asked`, `Building`). Every stored run, resource job, and reading of
requirements is in one current shape, checked as it is read: a record an
earlier console wrote in another is refused with what cannot be read,
never upgraded, and is to be removed by hand. The operator's acts: Cancel or Mark as failed on a deploy
(`POST /projects/:project/deploys/:id/fail`), on a resource job in a
database's drawer on the canvas (`POST /projects/:project/resource-jobs/:id/fail`), and on a
reading of requirements on Overview (`POST
/projects/:project/inspections/:id/fail`); each answers which act it was
(`act`: `cancelled` or `forced`) and is refused (409) for work that ends on
its own. Work on an external database is done by the worker itself, not
as a build: once claimed it is being done, so only a queued one is
cancelled. A forced resource job leaves the instance's record saying it is
being created or removed under that job's claim, which may be true: the
next job on the instance takes that claim over (`consoleJobTakeOver`), as
`telos resource ... --take-over` does by hand. Upgrading the console fails
nothing by itself: an inspection already stuck as described fails ten
minutes after its next failed attempt, and the deploy waiting on it then
fails.

A deploy reads the stage's receipt before it changes anything and
publishes its own only over that one (`putReceiptIfUnchanged`); a removal
deletes only the receipt it read (`deleteReceiptIfUnchanged`). A build
that outlived its run (one an operator forced while its build could not
be found) and finishes after a newer deploy fails as superseded instead of
overwriting the newer receipt.

Closing a PR or reaching its TTL queues removal using the preview's deployment
inputs, and removes the preview's own resource instances with it, only while
the preview exists: it has a record (or a receipt left without one), or a
resource instance is recorded as its (`previewExists`). A PR closed after its
preview expired, was removed on its page, or never got past a deploy that
changed nothing queues nothing. A console removal of a preview that is
already gone (another removal got there first) succeeds with nothing to do,
and the run history keeps a run for a preview's sake only while the preview
exists, so no failed removal of a gone preview stays pinned. Those
inputs are the newest run of the preview on its recorded base, deploy or
removal, whatever became of it; when none is on record they are rebuilt from
its receipt only when the receipt's settings revision matches its base's
current settings, and otherwise the preview and the worker's result say it
is not removed automatically and how it can be removed. A PR retargeted to another environment's branch has its preview
removed the same way (a `closed` trigger) and then deployed on the new base
as after a reopening; a preview's base never changes, and a deploy or retry
naming another base is refused. A reopened pull request is deployed again
as a new request keyed by its closing's run (`reopened`); once that run has
been compacted out of the run store, it is found in archived history
(which keeps each run's trigger), so the reopening still deploys. Manual
expiry cleanup uses that same per-preview queue. Failed cleanup remains
visible and can be retried while it is the latest attempt for that target. Disable automatic
deployment and remove dependent previews before tearing down a base environment.
A preview can always be removed on purpose: **Remove preview** on its page,
confirmed by typing its name (`POST /projects/:project/previews/:preview/remove`
with `confirm`), queues a removal made by hand (a `manual` trigger). It is
what removes a preview the console does not remove on its own: one whose
inputs are not on record and whose receipt does not prove its settings, or
one blocked for repair whose pull request stays open. It runs with the
preview's kept inputs when there are any, else with what is known now: the
preview's record (its name and base), the project's repository, its base's
current settings, or when those no longer configure the base, the frozen
settings of the newest kept run of the base or the preview that do, and the
commit the record names, else the head of the base's branch. When even that
is not known (no repository on the project, nothing that configures the
base, or no commit), the preview's page and the refusal say exactly which,
and what to set. Hosted previews are never removed with `telos destroy`,
which refuses hosted stages outside a console job. The removal needs only
its base's environment entry: a base whose previews were turned off since
still removes them.
Tearing down an environment's application keeps its resources, forked or
not; delete those on the environment's canvas. Configuration cannot be deleted while the environment
still holds anything (see Environments and projects).

## Rollback

Rolling back makes an earlier successful deploy of a permanent environment
live again. It is a new deploy that runs the earlier deploy's commit with the
settings that deploy was made with, so it takes as long as any deploy. The
deploy list offers it on every earlier successful deploy that differs from the
live one in commit or settings. The live deploy is the environment's newest
successful deploy when that deploy wrote its current receipt; once the
environment is removed nothing is live and nothing is offered (deploy
instead), and when the CLI deployed it last there is no console deploy to
compare with, so nothing is offered either.

What does not come back with it:

- **Databases.** Migrations only go forward. The confirmation lists the
  migrations applied since the earlier deploy, from every successful deploy
  of the environment after it (what each recorded as applied, and what each
  declared that the earlier one did not); they stay applied, and the
  earlier code runs against the newer schema. When a deploy since has no
  receipt on record, it says they cannot be determined.
- **Secrets.** They keep the values they have now.
- **Saved settings.** The environment's settings are not changed; the next
  ordinary deploy uses them again.

An environment that deploys on push stops doing so once it is rolled back, so
a later push does not put the newer commit straight back. It is rolled back
only once the rollback succeeds: while the rollback is queued or running,
pushes wait for it rather than race it, and if it fails, what was live stays
live and deploys on push carry on. It shows where it was rolled back to
until someone resumes it or deploys by hand, which ends the live rollback
and any still queued; a rollback requested later pauses again once it
succeeds. Resuming queues nothing itself; the worker's next pass deploys
the head of the branch again when what is live is no longer it.

Rolling back is the only way to make an earlier deploy live again. Retry
repeats only the newest attempt of a target, so it is not offered, and is
refused, on an earlier deploy. On an environment that deploys on push, what
is live is then the head of its branch, or a deploy of it is queued or
running, or the latest one failed and says so, or the environment is
rolled back (marked, and paused). A head whose own run has been followed by
a successful deploy of something else (another commit, source, or settings:
a rollback since resumed) counts as not yet requested, so the next pass
requests it again (`automaticTrigger`); a deploy by hand of the head itself
follows nothing.

A deploy can be rolled back to while its inputs are on record: the worker
keeps the inputs of each environment's ten most recent successful deploys
beyond the usual history. A deploy made before databases became resources is
refused, because running it again would manage databases itself. A preview is
not rolled back; push a revert to its pull request.

A rollback fails before anything changes when its settings name a connection,
binding, or resource that no longer exists, as any deploy does.

## Pull request review

The PR page is the home for its preview: status, resources, secrets, declaration
differences from the base environment, applied migrations, deployment history,
inline deployment/test logs, expiry, and cleanup retries. Deployment progress
distinguishes reading requirements, configuration problems, build preparation, tests, resource
changes, and recording the result. The latest 200 log events refresh during active
work; full logs remain linked in AWS. Old PR preview links
redirect there. These are recorded results, not a
production infrastructure dry run. Fork and draft PRs do not receive previews.

Approval requires the current PR head, the base environment's current
deployment-settings revision, matching successful deploy, and a live
unexpired preview whose live state is known: not while a deploy of it that
did not complete leaves what runs there uncertain (see Deployment
footprints), nor while the records cannot vouch for the access it was deployed with
to a database (its own or a shared one; `accessProblems`): one replaced
since (it would read and write another database than the one shown), one
whose record is not ready, or one no longer on record. The worker revokes an
approval that stops holding for either reason. The GitHub check remains pending until approval: an approval is stored
before the check is set, and the worker's next pass sets it if that write
failed. One rule (`approvalHolds`) decides whether an approval holds. Changing
those inputs requires review again; saving another environment's settings,
or the same settings again, does not. Merge uses GitHub's
expected-SHA API and respects repository rules.

**Enable branch protection** adds a dedicated ruleset with no bypass actors:
GitHub reviews, resolved conversations, and Telos checks for the projects following
that repository branch. Other rulesets are preserved. Reapply protection when
adding projects to the same branch. See GitHub's
[ruleset API](https://docs.github.com/en/rest/repos/rules#create-a-repository-ruleset).

## Behaviour changes

What the canvas work changed in how the console answers and runs work:

- Deploy by hand (`POST .../environments/:environment/deploy`) answers 409
  `notReady` when the commit's requirements are read and certainly unmet (a
  name nothing answers, a database that failed or is being deleted, a missing
  secret or connection). Work the deploy would wait for is not refused.
- A queued create or adopt job, not only a running one, holds every deploy of
  its project (`holdsDeploys`). A deploy that started anyway fails on a
  database still being created, saying so, rather than waiting.
- A deploy using a database with a delete queued on it fails: the database is
  being deleted.
- Deleting a database is refused while the environment's settings bind a
  declared name to it for the next deploy, and is accepted while its create
  is in flight: the delete is queued behind the create. A delete that finds no
  record when it is claimed (its create ended with nothing made) ends as done
  without a build.
- Pressing Deploy again returns the deploy already queued for the same
  commit and settings, when it is the newest work queued for the environment
  and not a rollback; either way, deploying by hand ends a rollback.
- A name can be bound to a database whose delete failed before changing
  anything; only one whose record says its delete failed is refused.

## Storage and compatibility

The workspace S3 bucket holds catalogs, receipts, preview records, configuration,
and encrypted credentials. Resources add these objects:

| Location in the bucket | Contents |
|---|---|
| `resources/<project>/<environment>/<kind>.<name>.json` | Resource instance record, under the environment's or preview's name |
| `secrets/<project>/_resource-connections.json` | Sealed access generations of the project's instances (each a connection URL, and a direct one where it differs), one secret per generation, keyed `<environment>.<kind>.<name>.<generation>`; written once, never changed, read through the `generation` a record names |
| `secrets/<project>/_resource-job-inputs.json` | Connection URLs sealed for queued `adopt` and `replace` jobs, by job id, until each job finishes |
| `state/<project>/_resources/<environment>/<kind>.<name>/` | Pulumi state of one instance's stack |
| `tools/telos.tgz` | Telos's source, for resource jobs |
| `footprints/<project>/<stage>/<attempt>.json` | A deploy attempt's footprint: its target, attempt, the instances it hands the application, and when; written before the application's infrastructure changes, removed when a later deploy of the target completes or the target is torn down (on this machine, `.telos/stages/<stage>/footprints/<attempt>.json`) |

An instance record names its owner, `{ kind: "environment", name }` or
`{ kind: "preview", name, environment }`, and is filed under its owner's
name. How long an instance lasts follows from its owner alone: a preview's
goes with the preview, an environment's stays until deleted. Its state is
flat: `status`; for a ready one the access `generation` it was committed
with; for one in flight the operation's `claim`; for a failed one `error`
and `during` (`provision` or `destroy`). `forkOf` is the instance it was
forked from, `{ kind, name, owner }`: an environment's instance of the
same resource. It is fixed when the record is
first written: provisioning an instance on record again with another
source, or with one when it started empty, is refused before anything is
claimed (delete it and create it again instead). Only a provider that forks
records it (Neon); on one that cannot (AWS RDS) the instance starts empty
and records none. A Neon instance's `details` name its `project` (under
`project.<group>`), its `branch`, and for a fork its `parentBranch`. A fork
is made only from an environment's ready instance (for a preview, its
base's), checked against that record. Its `provider` is a placement naming
exactly one provider. A record in any other shape was
written by an earlier Telos and is refused when read, with a message saying
to remove it and create the resource again.

A receipt (`receipts/<project>/<stage>/…`) records its `target` (the
environment, or the preview and its base) and, for each database, the
resource it was bound to and either the `instance` that answered it
(`{ kind, name, owner }`, with the access `generation` the application was
given) or `realizedBy: "stage"`. Its target names its stage. Every field
the receipt type requires (version, application, stage, target,
`provider`, `deployedAt`, `catalogFingerprint`, runtimes, databases, web
apps) is checked, and each optional one (run, commit, revisions,
`details`, `providers`) where present. A receipt in any other shape is
refused when read.

A preview's deploy renews its record (commit, deploy time, expiry) only
after its receipt is published, so the record never claims a deploy that
did not complete. Once the receipt is published the deploy has completed:
a renewal that keeps failing is logged, not thrown, and the record keeps
its earlier commit and expiry until the next deploy (or the reaper, at
that expiry).

A preview record (`previews/<project>/<name>.json`) keeps `resources`: per
resource, `{ use: "own", data: "fork" | "fresh" }` (what its instance
starts as: `fork` only where the base's provider forks) or `{ use: "share",
instance }` naming its base environment's instance. Its origin is a pull
request's (`pr`, with its `number`) or one made by hand (`manual`); no
preview is made for a branch. A record without its decisions, sharing any
other instance, with an origin missing what it needs, or with a field of
another type, is refused when read.

The workspace's project listing (`listProjects` on the host) covers every
project with receipts, resource records, preview records, deployment
footprints, or a configuration document, so the console can find a project whose record in
`apps/Applications` was lost.

Project secrets are kept as the project's secrets for the stage `_project`.
Console records use the existing secret store:

| Location under `telos-console` | Record |
|---|---|
| `apps/Applications` | Project repository and directory records, and a project's lifecycle while it is being forgotten (`lifecycle: { state: "forgetting", since }`; none when active), changed only by compare-and-set (creation, update, marking, releasing, and restoring each recompute from the index they read) |
| `connections/connection:<id>` | A workspace connection: a provider or GitHub credential |
| `deploys/RunsV3` | Frozen deployment requests and their execution state |
| `deploys/ResourceJobs` | Resource jobs: create and delete, and an external database's adopt, replace, and forget (which name their sealed input, never the URL) |
| `approvals/<project>:<number>` | Approved run, SHA, deployment-settings revision, identity, and time |
| `history/<project>` | Archived deployment history |
| `inspections/<source hash>` | Exact-commit requirements jobs |
| `migrations/model-v4` | Completed one-time model migration |
| `migrations/config:<project>`, `migrations/config:<project>:v<version>` | Configuration documents as they were before an upgrade: the first backup, then one per later upgrade by the version it upgraded from |
| `rollbacks/<project>:<environment>` | The rollback runs someone resumed from (`{ resumed, at }`); whether an environment is rolled back is derived from its live deploy |
| `worker/lease` | Atomic reconciliation lease |
| `logins/<code>` | One-time `telos login` codes, each removed when it is exchanged |

Once per worker pass the run store is compacted (so it can briefly hold
more between passes) to recent history, active work, unpublished results, the
last successful input for live targets, and for each preview on each base
its newest run until a removal of it succeeds. Each run records its target as
`{ kind: "environment", name }` or `{ kind: "preview", name, environment }`,
its settings as a deployment-settings revision, and its `trigger`: `push`,
`pull`, `closed`, `expired`, or `manual`, with the facts each needs, which
agree with its request's. A receipt written by a console deploy records
the run, the frozen document's revision (`documentRevision`), and the run's
deployment-settings revision (`settingsRevision`). A run, a resource job,
and an inspection record one execution state: queued; running, with when it
asked for its build and whether an uncertain start is being recovered;
succeeded; or failed, with its error (and, when it asked for a build never
found, when, and whether an operator forced it).
A resource job records its owner as a target, and the build that creates or
deletes its instance is given that owner (`TELOS_RESOURCE_JOB`): the worker
checks it against the records and never resolves the stage name again, as a
deploy takes its snapshot's target. Completed attempts are
archived before queue compaction, each with its target. Requirements results
live under `<project>/_inspections/<source hash>`, a name no environment can
have.

Runs, resource jobs, and readings of requirements are read only in their
current shape: one an earlier console stored in another is refused, naming
what cannot be read. Other records written in earlier shapes are read in
the current one, and stored that way at their next update:

- Archived history entries with `origin: "cli"` read as a CLI deploy known
  by its receipt, and those with `action: "reap"` as a bulk cleanup.
- Preview records without `source` (the repository and directory a
  preview was made from, written when it is created) are read as they
  are, their source unresolved: no pull request deploys to it, and it is
  removed on expiry or by hand. Nothing infers it from earlier runs.
- A receipt whose target is a preview with no preview record, left by a
  removal cut short after the record was deleted and before the receipt
  was, reads at the host as that preview's record: made by hand, of the
  base its target names, and already expired, so it is listed, resolved,
  and removed as the preview (by hand, or by expiry cleanup when its inputs
  are known), never shown as an environment. The receipt is not changed.
- Archived history that named `environment` and `from`.

The first worker pass explicitly migrates old project links, configuration,
and history. Legacy configuration is backed up. Frozen `RunsV2`
requests, including active work, keep their exact inputs; older `Runs`, `Jobs`,
and receipts become archived history. Attempts without snapshots cannot be
retried. Normal readers only use the current model after migration.

Configuration documents are version 5. A worker pass upgrades older
documents. Upgrading from version 4 renames `resources` to `services`.
Upgrading from version 3 drops database entries
(`resources.databases`) and keeps everything else. Each database has to be
created as a resource before the next deploy, and that deploy removes the
databases the environment's earlier deploys created, with their data. The
document as it was is backed up under `config:<project>:v<version>`, or
under `config:<project>` when the project has no earlier backup.

A connection record whose provider, credential, and status do not fit
together (an AWS connection holding an API key, a verified AWS connection
naming no role, a provider Telos does not know, unreadable JSON) is read
as unusable: Connections lists it with the reason, nothing deploys with
it, and it can be replaced (an API key) or removed, unless something still
depends on it (see Connections: removing one). The stored record is not
changed.

A project record keeps `repository` and `directory` flat. A `directory`
stored without a `repository` is ignored when read.

The API retains `/connections` and existing credential IDs for compatibility.
It rejects creating or modifying environment-scoped provider connections. A
key an earlier console kept for one environment stays where the connection
migration put it, under that environment, and nothing reads it.

## Run and validate

```bash
cd cloud/console
bun telos dev
bun telos test
bun run check
bun run --cwd web check
bun run --cwd web build
```

To deploy and serve the Console locally on port 4100, run `bun run local:deploy`
followed by `bun run local:serve`.

Install or upgrade with `telos console install` / `telos console upgrade` from
an application's workspace. Sign in with `telos login`. Console bootstrap and
recovery remain CLI operations; other hosted mutations use the console.
