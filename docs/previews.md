# Previews

A preview is an expiring copy of an environment, its base. Previews are made
in these ways, and in no other:

- For a pull request, by the console: `production` can follow `main`; PR #42
  into `main` gets `pr-42`. This is the hosted workflow, and most of this
  page.
- By hand, with `telos preview create <name> --from <environment>`, for a
  project whose environments run on this machine (see
  [Named previews](#named-previews-on-this-machine)). Against a hosted
  workspace the command refuses: hosted previews are managed in the console.
- By hand, with `telos deploy --env <name>`, when `<name>` is no declared
  environment and carries the preview prefix of exactly one environment
  (`previews.prefix`, which only a configuration declared in code, run on
  this machine, can set): the first deploy of such a name makes a preview of
  that environment, as `preview create` would (see
  [Named previews](#named-previews-on-this-machine)). The hosted console
  does not accept `previews.prefix`, so no hosted name is read this way.

Its runtimes, web apps, and database instances are separate, except for
infrastructure deliberately shared by its base. No preview is made for a
pushed branch: see [First-version limits](#first-version-limits).

Enable previews in the console's environment settings. Choose lifetime, maximum
count, and fresh or forked databases. The form defaults to fresh databases.
The worker synchronizes GitHub every minute, deploys new PR revisions, and removes
previews when the PR closes or its lifetime ends. Forks and drafts are skipped.
The maximum counts both live previews and queued/running preview targets.

The console's Pull requests page shows the deployed preview and its recorded
declaration changes and migrations. Approval applies to the current commit,
settings revision, and deployment. Enable branch protection to require that
approval and GitHub code reviews before merging. A merge into an environment
with automatic deployments queues that new branch head.

Names of the form `pr-<number>` are kept for previews: no environment, and no
environment's resource, can take one, or the name of any existing preview.
Both configuration validators (`defineTelosConfig` and the hosted document's)
refuse an environment named `pr-<number>`, and one carrying a declared
preview prefix. A configuration that still declares an environment under an
existing preview's name (written before this was checked) resolves the name
as that environment, but deploying it is refused, saying to remove the
preview or rename the environment; removing it (the console removing the
preview, or `telos destroy` for a stage that runs on this machine) removes
the preview. The
console does not accept `previews.prefix`; a configuration written for the CLI
may still set it.

A preview exists from the moment its first deploy starts: its record is
written before any of its own database instances is created, and only if no
record of that name exists yet. Of two first deploys of one name, one
creates the record; the other reads it, and if it names another base it is
refused before anything is built or changed. Every later write of the
record (its resource decisions, a successful deploy, a failed cleanup) is
made only over the record it was derived from, and is worked out again from
what is stored when another writer got there first, so a preview's base and
its decisions are never overwritten. A removal deletes only the record it
read before tearing down: if a deploy changed it meanwhile, the removal
fails and the record and receipt stay, to be removed again. The reaper never
brings back or overwrites a record that changed while it was destroying it. A first deploy
that fails leaves a preview that is listed, expires, and is removed with its
instances like any other. Its lifetime counts from when it was created until
a deploy succeeds, and from each successful deploy after that.

A preview's base environment is fixed for its lifetime. When a pull request
is retargeted to another environment's branch, the worker removes its
preview with the inputs of its old base, as if the pull request had closed,
and once it is gone deploys the pull request as a new preview of the new
base, as after a reopening. Nothing is deployed on the new base while the
old preview exists; if its removal fails, the failure stays visible with a
retry. A deploy that names another base than the preview's record is
refused, by the console and by `telos deploy --from`, before anything
changes: remove the preview first. The console checks this, a repair
block, and the preview's source when a deploy is queued and again just
before its build starts, so a deploy queued before the preview's record
was written is still judged on it.

A preview also keeps the repository and directory it was made from. When
the project is pointed at another repository or directory, no pull request
of the new source deploys to a preview made from the old one, even of the
same number: the preview's page and the worker's result say so, and it is
removed when it expires, when its own pull request (in the repository it
was made from) closes, or with **Remove preview**, always from its own
source. A deploy of another source is refused before anything is bound or
built, wherever it comes from: when it is queued, again when it starts,
and by the control plane, so of two first deploys of one preview from two
sources one makes it and the other changes nothing. A pull request's
deploy queued from the project's old source before it was pointed at the
new one does not start. A preview whose record does not say its
source (one made with the local CLI) gets no pull request deploys until it
is removed.

A preview whose record, own instances, and shared instances disagree about
its base is blocked for repair: its page says so,
its deploys are refused, and removing it (closing the pull request, expiry,
**Remove preview** on its page in the console, or `telos destroy` for a
stage that runs on this machine) is allowed and removes the instances made
for either base.

The console keeps the inputs of each preview's newest deploy or removal
attempt from each source until a removal of it succeeds, whether its
deploys succeeded or not, so a preview whose first deploy failed, or whose
removal failed, can always be removed, and it is removed with the inputs
of its own source. An attempt that failed before any build ran changed
nothing and is never what a preview is removed with. A preview whose inputs were discarded by an earlier
console is removed with inputs rebuilt from its receipt when the receipt's
deployment-settings revision equals what its base's current settings give;
otherwise the preview and the worker's result say it is not removed
automatically, and an operator removes it by hand.

A failed deploy or cleanup can be retried from deployment history with the same
saved inputs. **Request preview** creates a fresh attempt using current inputs,
including after expiry. See [getting started](getting-started.md).

## Removing a preview by hand

Every preview can be removed on purpose. In the console, **Remove preview**
on the preview's page asks for its name and queues a removal made by hand.
That is the way out for a preview the console does not remove on its own:
one with no kept inputs whose receipt does not prove its settings, or one
blocked for repair whose pull request stays open. A preview of a hosted
environment is only removed this way or by the console's own closing and
expiry: `telos destroy` refuses hosted stages outside a console job. For a
project whose environments run on this machine, `telos destroy --env <name>
--yes` removes it.

The console's removal runs with the preview's kept inputs when there are
any. Otherwise, since a person confirmed it, it runs with what is known now:
the preview's record (its name and base), the project's repository, its
base's current settings (or, when the settings no longer configure the
base, the frozen settings of the newest kept deploy of the base or the
preview that do), and the commit its record names, else the head of its
base's branch. When even that is not enough, the preview's page and the
refusal name exactly what is missing (the project's repository, settings
for its base, or a commit) and what to set.

Removing a preview needs only its base's environment entry: a preview made
while its base had previews is removed after previews are turned off. A
preview whose base is no longer in the configuration is refused, saying to
declare the base again with the provider it had, since nothing else says
which provider made it. A base environment is not torn down while any
preview of it exists, whether or not its previews are still turned on.

## Named previews on this machine

`telos preview create <name> --from <environment> [--ttl 30d]` deploys a
preview named `<name>` of `<environment>`, made by hand (its origin is
`manual`), for a project whose environments run on this machine. It is
listed by `telos preview list`, expires like any other, and is removed by
`telos preview reap` once expired or by `telos destroy --env <name> --yes`.
A name the configuration declares is that environment, not a preview, and
so is the name of an environment whose deploy or resources are on record
though the configuration no longer declares it: creating a preview under it
is refused. The preview's base is fixed once its record is written, as any
preview's.
`telos deploy --env <name>` deploys an existing preview of that name, and
makes one when the name carries exactly one environment's `previews.prefix`
(with several, `--from <environment>` says which); any other undeclared name
is refused as an environment the configuration does not declare.

A preview's own resource instances are made by its deploy, which first
records, per resource, whether it shares its base's instance or owns one
(forked or fresh). `telos resource create <kind> <name> --env <preview>`
agrees with that decision or is refused: it makes the preview's own instance
only where the preview is recorded to own one, with `--fork <base>` for a
fork and without for a fresh one, and never before the preview's deploy has
recorded a decision, nor beside a share.

## Data: an instance of each resource

A preview takes its base environment's bindings and, unless it shares one,
gets its own instance of each bound database resource on its first deploy. The instance runs on the
same provider as the base environment's and is removed with the preview. The
base environment's instance has to be ready first. A fork names the
instance it was copied from, and the provider forks from that instance's
recorded details: on Neon, a branch of its project created from its own
branch, so a fork of an environment that is itself a fork copies that
environment's data, not its project's default branch. An instance whose
record names no branch (recorded before Telos kept one) is forked from its
project's default branch only when it was not itself forked, which is
where its data is; a fork without one is refused, saying to create it
again. Where an instance's data came from is fixed once it is recorded:
it cannot be provisioned again from another source.

The base environment's `previews.data` says what the instance starts with:

- `"fork"` (the default) copies the base environment's instance with its
  data, on providers that can fork. On Neon the fork is a branch of the base
  instance's project with its own compute endpoint, so only migrations newer
  than the base's run against it. A provider that cannot fork, such
  as AWS RDS, starts the instance empty, and it is not recorded as a fork;
  the preview's record says it started `fresh`.
- `"fresh"` starts empty and runs every migration, which is what you want for
  previews of production.

`previews.databases` sets a rule for one resource that differs from `data`:

```json
"previews": { "data": "fork", "databases": { "Analytics": "share" } }
```

`"fork"` and `"fresh"` are as above. `"share"` creates nothing: the preview
uses the base environment's own instance and reads and writes the same data.
An external database is always shared. The console sets these on the base
environment's canvas, in each database's drawer under Previews.

A preview decides what it does for each resource on the deploy that first
needs it, and keeps that decision on its record: every later deploy of it
reads the decision, so changing these settings applies to previews created
afterwards, and to resources a preview binds for the first time. A preview
recorded before previews kept decisions is read as its own instances and
last deploy show, and keeps that from its next deploy.

What answers each declared database is worked out in one place,
`resolveBindings` in the control plane, which the deploy, the console's
pre-deploy check, and the console's binding views all ask, so they agree:
a shared resource is answered by the shared instance (which must be ready);
an owned one by the preview's own instance, or, while it has none or its
creation failed, by one its deploy makes from the base's ready instance.
Two declared databases bound to one resource are refused: each needs a
resource of its own, since migrations are kept per database.

A preview's own instance that a deploy started making and did not finish
(the deploy was cut short) stays provisioning under that deploy's claim.
The next deploy of the preview, such as a retry, finishes it, taking the
claim over; the pre-deploy check lets it through. Work a resource job or
someone running `telos resource` by hand holds is theirs: the deploy stops
and says it is not ready.

A preview's own instance whose removal failed is never created again or
used by a deploy: it may be partly gone. The deploy stops and says to
delete it again.

While a preview shares an instance, that instance cannot be deleted, even
when its own environment no longer binds it: removing the preview comes
first. A preview's canvas shows a shared
database as shared, with the environment whose instance answers it.

A forked Neon instance connects with the same `telos` role as its base,
resolved through Neon's connection URI API when it is created.

## Stable URLs: one shared front door

By default each preview gets its own CloudFront distribution and a random
hostname, and destroy waits about four minutes for CloudFront. Adding a URL
pattern to the environment's previews replaces that with one front door the
environment owns:

```json
"previews": { "ttl": "7d", "url": "https://{stage}.preview.shop.example.com" }
```

Set this pattern in the console's advanced project configuration. `{stage}`
must be the whole first label. Select a Route 53 zone in the deploying AWS
account, or a Cloudflare workspace connection through the environment's `dns`
setting. The zone must contain the preview domain.

Either way the zone for `example.com` or any parent of the preview domain
works; Telos walks up to the nearest one. Cloudflare records are created
DNS-only, not proxied, so CloudFront keeps the certificate and the cache.
Deploy the base environment in the console first, then open a PR into its
branch. The resulting URL is `https://pr-42.preview.shop.example.com`.

What the base environment builds on that first deploy, and keeps: a wildcard
certificate validated through DNS, one CloudFront distribution with a
viewer-request function and key-value store, the assets bucket previews
upload into, a small router Lambda, and the wildcard DNS record. The
certificate validation takes a few minutes the first time only.

What a preview owns: its runtime and database instances, its assets under
`<environment>/` in the shared bucket, and one key in the route store mapping the
environment to its runtime host. No distribution, certificate, or DNS record, so
create and destroy take seconds and nothing waits on CloudFront.

How a request flows: the edge function reads the environment from the hostname
and looks it up in the store. API paths are rewritten for the router, which
proxies to that preview's runtime. Every other path is served from the
preview's prefix in the bucket, with the SPA fallback to its `index.html`.
An unknown environment gets a plain 404 at the edge saying the preview is gone.
The route store takes a few seconds to propagate, so right after a deploy
the URL may briefly answer with that 404, and right after a destroy with a
bare 403 from the assets bucket.

Guard rails: previews can only add their own key and objects; destroying
the base environment is refused while any preview is live; the router only
proxies to Lambda function URLs in the environment's region; and the shared door
serves exactly one web app, so apps with several keep per-preview
distributions for now.

## First-version limits

Hosted previews are for same-repository, non-draft pull requests only.
Standalone named previews (other than `telos preview create` on this
machine), artifact promotion, and fork approval are not part of this console
workflow. `previews.max` is the most previews of an environment the console
makes for pull requests; a pull request beyond it gets none until another
closes.

No preview is made for a pushed branch. `previews.branches`, which an
earlier Telos accepted although nothing acted on it, is refused wherever
settings are written (the console, `telos config`, and `defineTelosConfig`),
and a stored or frozen document that still carries it is read without it,
so it keeps deploying. `telos deploy --origin branch` deploys only an
environment: naming a preview with it is refused before anything changes. Shared ingress supports one web app per
application. Declaration comparisons show recorded changes, not a production
infrastructure plan. Cleanup failures are visible deployments with a retry.
