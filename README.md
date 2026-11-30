# Telos

A TypeScript backend framework where infrastructure is declared beside the
code that uses it and a compiler turns those declarations into typed clients,
HTTP surfaces, and a provider-neutral deployment plan.

## Layout

| Path | Contents |
|---|---|
| `packages/telos` | The app-facing SDK (`telos`). Provider-neutral declarations, runtime, and test helpers. |
| `packages/compiler` | `@telos/compiler`. Discovery, contract extraction, code generation, and the catalog. |
| `packages/cli` | `@telos/cli`. The `telos` binary. |
| `packages/control-plane` | `@telos/control-plane`. Plans a deployment from the catalog and build, loads environment config, writes receipts. |
| `packages/providers/*` | Deployment targets. `local` realizes a plan on this machine; `aws` and `neon` follow the same contract; `cloudflare` holds an environment's DNS (`dns: cloudflare()`) for the records shared preview ingress needs. |
| `examples/` | Example applications, each an end-to-end test target. `notes` is the smallest useful app; `shop` has two aggregates, a unit of work across them, constraints as outcomes, and repositories. |
| `cloud/` | The hosted product. `cloud/console` is the web console, itself a Telos app. Nothing outside this directory imports from it. |

## Develop

```bash
bun install
bun run check
bun run test
cd examples/notes && bun telos dev
```

## Console workflow

Hosted projects follow GitHub repositories; environments follow exact branches.
The console owns provider accounts, hosted settings, deployments, and PR preview
approvals. Start with [the setup guide](docs/getting-started.md). Local development
and console bootstrap remain CLI workflows.

## CLI

Run from anywhere inside an application (a directory tree with `telos.app.ts`).
Hosted mutations use the console. The deploy, destroy, configuration-edit,
provider-key, and secret-edit CLI operations below are for local environments;
console workers use them internally with frozen inputs.

| Command | What it does |
|---|---|
| `telos tools list \| install <name>` | Tooling telos relies on. Pulumi is managed by telos, pinned to the SDK version and installed on first use under `~/.telos/tools`; the AWS CLI is optional and only needed to create and renew SSO profiles. |
| `telos dev [--port N]` | Regenerates, runs the app with databases persisted under `.telos/local`, starts each web app's dev server with the API proxied at its `api` prefix, and restarts the API on backend changes. |
| `telos gen` | Compiles declarations and writes `.telos/gen/~telos/{clients,server,http,openapi}.ts`. |
| `telos test [filter] [--gaps]` | Regenerates, then runs Vitest. `--gaps` reports every declaration no test exercised. |
| `telos db migrate` | Applies pending `*.sql` migrations to the local databases. |
| `telos db make-migration <name>` | Generates the next migration by diffing the Drizzle schema against the last snapshot. |
| `telos db check` | Fails if the schema has changes no migration captures. |
| `telos workspace status \| connect aws --region <r>` | Where telos keeps state, environment secrets, and receipts for non-local environments. `connect aws` creates the bucket and key; `telos console install` then adds a web console in that account. |
| `telos provider list [--env <s>] \| check <name> --env <s> \| secrets <name> --env <s> [--set]` | The providers each environment uses and what each realizes. `list` shows every environment's providers with the secrets they need and whether each is set; `check` runs one provider's tooling, secret, and preflight checks; `secrets --set` prompts for that provider's missing secrets. |
| `telos login [--print]` | Signs in to the workspace with your AWS credentials, renewing the profile's SSO session when it has lapsed, and opens the console already signed in. No password or token. |
| `telos console install \| upgrade \| open \| status \| destroy` | A web console in the workspace's AWS account that reads the same bucket the CLI deploys through. `install` deploys it; `open` is the same as `telos login`. |
| `telos config show \| set <file.json> \| edit` | The environments and preview policy the workspace keeps for the app. Validated on every write; `edit` opens `$EDITOR` for a local workspace. |
| `telos secret list \| set <Name> \| unset <Name>` | Environment secrets on the workspace (`--env`, default local; `--project` for a value every environment of the project reads when it has none of its own; `--shared` for custom secrets every project may read). `set` prompts for the value with hidden input, or reads it from stdin when piped, so it never lands in shell history. |
| `telos connection list \| set <provider[:name]> \| unset <provider[:name]>` | The workspace's connections to providers. `set` stores an API key as a connection (`neon`, `neon:work`); AWS accounts and GitHub are connected in the console. |
| `telos build` | Bundles each runtime into a self-contained Node ESM module exporting `fetch`, builds each web app, copies migrations, and writes `.telos/build/manifest.json`. |
| `telos deploy --env <name> [--no-build]` | Builds, plans from the catalog and build, and realizes the plan with the environment's provider; writes a local receipt under `.telos/stages/<name>/`. |
| `telos destroy --env <name> [--yes]` | Tears down an environment's application after showing the receipt and confirming. Its resources stay; a preview's own instances are removed with it. |
| `telos resource list [--env <name>] [--json] \| create database <Name> --env <name> --on <neon\|aws> [--region <r>] [--connection <id>] [--fork <environment>] \| destroy database <Name> --env <name> [--yes]` | A project's resources: databases it owns apart from any commit, one instance per environment. `create` provisions one in a connected provider account, or retries one that failed; `destroy` deletes it and its data, and is refused while the deployed application uses it or a preview was forked from it. `--project <name>` names the project when there is no application in the directory. |
| `telos preview create <name> --from <environment> \| list [--json] \| reap [--dry-run]` | Previews of an environment, as its `previews` settings allow. `list` shows each deployed preview with its URL and expiry; `reap` destroys the ones past their TTL. Hosted PR previews are managed by the console. |
| `telos serve --env <name>` | Runs a deployed environment in the foreground, for providers that workspace locally. |
| `telos catalog [--check]` | Writes the catalog baseline to `telos.catalog.json`; `--check` fails with a diff if the app's surface changed. |

## Module layout

The examples use the following layout for navigation. Architecture rules follow
registered declarations and dependencies; neither directory names nor filename
suffixes grant permissions.

| Directory | Contents | Rule |
|---|---|---|
| `domain/` | Entity and value types, invariants, pure computations. | Ordinary TypeScript; endpoint dependency rules apply when reached from an endpoint. |
| `features/` | One directory per use case: the `*.api.ts` declaration, an optional sibling `*.handler.ts`, and any `*.reader.ts`. | Registered endpoints reach data through registered repositories, readers, and ports. |
| `database/` | The `*.database.ts` declaration, `schema/`, generated `migrations/`, and `repositories/`. | Migrations are generated from the schema, never hand-written. |
| `ports/` | One directory per boundary: the `*.port.ts` declaration and its adapters, named by implementation. | |
| `testing/` | Support code for tests (`support.ts`) and tests that span several use cases. Fakes stay beside what they fake: `products.repository.fake.ts`. | |

### Import aliases

Each app declares one tsconfig path alias per module beside `~telos/*`, for
example `"~shop/*": ["./shop/*"]`. Cross-layer imports inside a module use
the alias (`~shop/domain/order.ts`); imports within one directory stay
relative (`./listOrders.reader.ts`). Bun and the compiler read the aliases from
tsconfig, and `telos test` derives its Vitest aliases from the same entries.
The purity rules resolve aliases before checking, so an alias cannot route
around them.

## Testing

`telos test` honors the include/exclude patterns in the application's Vitest
config. Without a config it uses Vitest's standard test/spec patterns. Test
filenames do not exempt code that production endpoints actually reference.

| Layer | Fixture | What to assert |
|---|---|---|
| `domain/` | none | Invariants and computations, plain Vitest. |
| Repositories | `createTestDatabase("Name")` plus `contract()` | The same cases pass against the database and against `repo.fake()`. |
| Readers | `createTestDatabase("Name")` | Shape and ordering, against a real database. |
| Use cases | `createTestApp()` | Outcomes and side effects through `~telos/clients`; one HTTP request per endpoint for status codes and wire validation. |
| Ports | `contract()` | The live adapter and the fake behave the same. |

Use-case tests live beside the use case: `features/placeOrder/placeOrder.test.ts`
next to `placeOrder.api.ts`. `useTestApp()` boots the whole application once
for the file with in-memory databases, test port adapters, and a frozen clock
starting at `2026-01-01T00:00:00Z`, resets it before every test, and disposes
it afterwards. `useTestDatabase("Name")` does the same for one database.
Move time with `app.clock.advance("1h")` or `app.clock.set(...)`.

```ts
const app = useTestApp({ ports: { Notifications: recorder } });

it("reserves stock and notifies after commit", async () => {
	const order = await shop.placeOrder({ ... });
	expect((await app.json("GET", `/orders/${order.id}`)).status).toBe(200);
});
```

### Build and deployed processes

`telos build` produces provider-neutral artifacts under `.telos/build/`: one
bundle per runtime (a Node ESM module whose default export is the app and
whose `fetch` export serves it), each database's migrations, each web app's
static assets, and a manifest with content hashes and the catalog fingerprint.
A deployed process boots with `TELOS_BINDINGS`, a JSON document of database
URLs and secret values by name, provided by the deployer. Databases open by URL
scheme: `postgres://` through node-postgres, `pglite://<dir>` embedded, so the
local environment needs no database server. Port adapters use `default`; the clock is
the system clock. Providers run migrations at deploy time, not the process.

### Environments and providers

Every app has a built-in `local` environment for deploy and serve. It uses
port `4000` by default. Set `TELOS_LOCAL_PORT` when deploying and serving to
use a different port. `telos setup` can set up local secrets and save custom
local environments in the checkout's config document.

`telos deploy --env local` builds, plans, and hands the plan to the provider.
The plan is provider-neutral: runtimes with their routes, databases with
migrations, secret names, and web apps with their API prefix. The local
provider migrates embedded databases under `.telos/environments/local/`, copies each
runtime into an immutable release, and `telos serve --env local` serves the
API and the web app from one origin. The AWS provider implements the
same contract with Pulumi: each runtime as a Lambda behind a function URL, each
web app in S3 behind CloudFront with the API prefix routed to the Lambda and
SPA fallback, `TELOS_BINDINGS` held as a secret in Lambda's environment, and
state on the workspace. Its deploy creates no database. Each declared database
is answered by a resource created beforehand (see [Resources](#resources)):
the deploy reads that resource's connection from the workspace, stops before
changing anything if one is missing or not ready, and runs migrations from
the deploying machine. The local provider is the exception: it runs the
whole environment and keeps its own databases.
Its Pulumi program is unit-tested with Pulumi mocks, so the resource graph is
verified without an account. Every deploy writes a receipt: what was
deployed, where, which migrations ran, which resource each database was
bound to, and which providers realized which kinds with the secrets they
asked for, never secret values.

### Configuration on the workspace

Hosted environments live in the console-managed configuration document.
Run `telos workspace connect aws --region <region> [--profile <name>]` once
per checkout to save the workspace binding in `.telos/workspace.json`.
CI can supply the binding as JSON in `TELOS_WORKSPACE`, for example
`{"account":"123456789012","region":"us-east-2"}`. It takes precedence over
the per-checkout binding. Use the AWS credential chain or an AWS profile for
authentication.

Existing apps can still use `telos.config.ts` for custom provider instances.
To migrate a file that only selects an AWS workspace and declares
`local()`, connect the checkout to the same workspace, update CI to pass
the workspace binding, and remove the file. If the legacy config uses a
custom bucket or KMS alias, carry `bucket` and `kmsAlias` into the binding.

The document is plain data, one entry per environment naming its provider by
package and its options; `connection: "aws:staging"` refers to a connection the
workspace holds rather than carrying credentials:

```json
{ "version": 5,
  "environments": {
    "dev": { "provider": { "aws": { "region": "us-east-2" } },
             "branch": "develop", "previews": { "ttl": "7d" } },
    "staging": { "branch": "staging", "provider": { "aws": { "region": "us-east-2", "connection": "aws:staging" } } }
  } }
```

Edit hosted settings in the console. Every write validates its revision to reject
stale edits. Each deploy saves the commit and configuration snapshot that its
worker will use, ignoring hosted overrides in the checked-out repository.
Earlier document shapes are upgraded when read. A version 4 document's `resources` field becomes `services`. A version 3
document's database entries (`resources.databases`) are dropped, and each database
has to be created as a resource before the next deploy. That deploy removes
the databases the environment's earlier deploys created, with their data, so
copy across anything you want to keep first.

### Runs on

A deployed application is a set of services: its runtimes, which run the
code's modules, and its web apps. An environment's provider runs every
service by default, and `services` says what a single declared runtime or
web app runs on, by kind and name:

```json
"prod": {
  "provider": { "aws": { "region": "us-east-2" } },
  "services": { "webApps": { "Shop": { "aws": { "region": "us-east-1" } } } }
}
```

Resolution is the service's own entry, else the
environment's provider; there is no kind-level default. Code owns what
exists, so an entry must name something the application declares; the
console checks it against the last deploy's catalog and the CLI against the
build. Each provider is asked once per kind for only what it owns, and the
receipt records the provider of each one. A database is a resource, not a service, so
`services.databases` is rejected. See
[docs/runs-on.md](docs/runs-on.md).

### Resources

A resource is infrastructure a project owns apart from any commit. The only
kind today is a database. It has one name in the project and one instance per
environment, each in its own Pulumi stack, created in a connected provider
account (Neon or AWS RDS). Its connection is sealed in the workspace.

```bash
telos resource create database Shop --env prod --on neon --region aws-us-east-2
telos resource create database Reports --env prod --on aws --region us-east-2
telos resource list --env prod
```

An external database, one you already run, can be a resource too. Telos seals its connection
URL and never creates, copies, or deletes the database; a preview always
uses the same one:

```bash
telos resource create database Billing --env prod --on external   # prompts for the URL, or reads stdin
```

The console does the same on an environment's canvas (its Overview). Code declares
the databases it needs by name, and a binding says which resource answers
each name in an environment. A name with no entry is answered by the resource
of the same name:

```json
"prod": {
  "provider": { "aws": { "region": "us-east-2" } },
  "bindings": { "databases": { "Reports": "Analytics" } }
}
```

A deploy connects to the bound resources, runs migrations, and deploys
runtimes and web apps as one unit. `telos doctor --env <name>` reports each
declared database's binding. Destroying an environment's application keeps
its resources. `telos resource destroy database <Name> --env <name>` deletes
a resource and its data.

### Workspace providers

A connection is a credential the workspace holds for a provider: the role
another AWS account lets it assume, a Neon or Cloudflare API key, the GitHub
App. Each is one sealed record, credential included, with a stable id:
`aws:production`, `neon` for a provider's default key, `neon:work` for a
second one. Connect them in the console under Workspace, Providers & GitHub. Configuration refers to a
connection by id:

```json
"prod": {
  "provider": { "aws": { "connection": "aws:production", "region": "us-east-2" } },
  "dns": { "cloudflare": { "connection": "cloudflare:team" } }
}
```

A resource names its connection when it is created:

```bash
telos resource create database Shop --env prod --on neon --region aws-us-east-2 --connection neon:work
```

At deploy time the control plane reads the credential from the record: an
AWS connection becomes the role to assume, an API key is handed to the
provider under the synthetic secret name `connection:<id>`. Nothing is copied
into the document or into any environment's secrets. Omitting `connection`
uses the provider's default connection. Provider credentials are workspace-wide. Application secrets can belong to an
environment, to a project, or be shared by the workspace, and are edited in
the console. A secret is read from the environment, then a preview's base
environment, then the project, then the workspace.


### Previews

New project? Start with [docs/getting-started.md](docs/getting-started.md).

A preview is a child of an environment: a copy of it that expires. Each
environment says whether it has previews and which Git branch it tracks: a
pull request into that branch gets a preview of that environment,
`previews.branches` previews pushed branches without one, and
`telos preview create <name> --from <environment>` makes one by hand. A
preview deploys as a copy of its base: it runs on the same providers with the same bindings, its
own instance of each bound resource, and secrets read through to the base
when it has none of its own.

```ts
export default defineTelosConfig({
	environments: {
		dev: {
			provider: aws({ region: "us-east-2" }),
			branch: "develop",
			deploy: "on-push",
			previews: { ttl: "7d", data: "fork" },
		},
	},
});
```

```bash
telos resource create database Shop --env dev --on neon --region aws-us-east-2
```

`telos deploy --env pr-42` then needs no other configuration and no extra
secrets. On its first deploy the preview gets its own instance of each bound
resource: a fork of `dev`'s (a copy with its data, on providers that can
fork, such as Neon) or a fresh one, as `previews.data` says.
`previews.databases.<Resource>` sets `"fork"`, `"fresh"`, or `"share"` for
one resource; `share` makes the preview use `dev`'s own instance. The
workspace keeps a record of the preview: its environment, what
made it, the commit, and an expiry that every deploy renews. The console
lists previews under their environment. `telos destroy --env pr-42 --yes` tears it down with its own instances, and
`telos preview reap` destroys whichever previews have expired, for close
events that never arrived. Enable pull request previews in Telos Console
for hosted environments. Add
`url: "https://{stage}.preview.example.com"` to the policy and the base environment
builds one shared front door (wildcard certificate, distribution, route
store) that every preview attaches to in seconds with a stable hostname. The
step-by-step recipe for a new project, including the OIDC role and the
Route 53 zone the shared door needs, is in [docs/previews.md](docs/previews.md).

### Contract baseline

`telos.catalog.json` at the app root is the committed description of the
application's surface: modules, routes, error kinds, databases with their
migrations, ports, repositories, and readers. `telos catalog --check` in CI
fails with a leaf-level diff when the surface changes, so a renamed route or a
dropped error kind is a deliberate commit rather than an accident.

### Gaps

`telos test --gaps` compares what the tests exercised against what the
application declares and lists what nothing reached: endpoints never called,
exposed endpoints never requested over HTTP, error kinds never produced, port
adapters never constructed, repository methods and readers never called, and
declarations no test loaded at all. It is coverage in the application's own
vocabulary rather than line numbers, and it doubles as the list of what the
tests are expected to cover. Adapter tests construct an adapter through its
factory with `constructAdapter(port, "default")` so the report can see it.

### Time

Read the clock from `telos/clock`, never from `new Date()`, so tests can
control it and the application has one source of time:

```ts
import { clock } from "telos/clock";
await db.insert(orders).values({ ...order, createdAt: clock.iso() });
```

Under `telos dev` and in deployed environments it is the system clock; under
`telos test` it is the frozen `TestClock`. Timestamps the application asserts
on are written by the application from the clock, not by a database default.

## Declarations

The compiler starts at `telos.app.ts` and follows explicit module and web app
registrations. Each module registers its endpoints, databases, ports,
repositories, readers, and secrets. Filenames do not determine membership or
ownership; the examples retain descriptive suffixes for navigation.

```ts
// notes/composition.ts
import { defineModule } from "telos/module";
import { getNote } from "./getNote.ts";
import { notesDb } from "./storage.ts";
import { notifications } from "./notifications.ts";

export const notes = defineModule({
    name: "notes",
    endpoints: { get: getNote },
    databases: [notesDb],
    ports: [notifications],
});

// telos.app.ts
import { defineApplication } from "telos/app";
import { notes } from "./notes/composition.ts";

export default defineApplication({ name: "notes", modules: [notes] });
```

The key `get` gives the endpoint its public address `notes.get`, independently
of the exported function's name or location. Add web apps to the application's
`webApps: [shopWeb]` array. Every endpoint and resource must be exported from
its declaration module, and each declaration is registered once. Register all
resources the module uses; importing a resource alone does not register it.

Composition is analyzed statically without evaluating application modules.
Object and array literals, const references, default exports, import aliases,
namespace imports, and re-exports are supported. Spreads, computed keys,
conditional registrations, and function-generated composition are rejected.
Unregistered declarations do not enter the manifest. Endpoint restrictions follow
referenced helpers regardless of filenames, including helpers named `*.test.ts`
or `*.reader.ts`. A registered reader does not exempt other declarations in its
module. Domain helpers need no registration.

| Registration | Declaration |
|---|---|
| `modules` | `defineModule({ name, endpoints, databases?, ports?, repositories?, readers?, secrets? })` |
| `endpoints` | `api({ mode, expose, method, path }, async (input: I): Promise<O> => …)` |
| `databases` | `database("Name", { migrations: "./migrations" })` |
| `ports` | `port<Payments>("Name", { default, local?, test? })` |
| `repositories` | `repository("Name", { database, table, entity, constraints?, methods? })` |
| `readers` | `reader("Name", { database }, (q) => async (...) => ...)` |
| `secrets` | `secret("Name")`, read by calling its handle where needed |
| `webApps` (application) | `webApp("Name", { directory: "./web", api: "/api", local: { command, port } })` |

Request and response types are extracted from the handler signature. Generated
clients are imported from `~telos/clients`.

A module was called a service in earlier versions. To migrate an app,
replace `defineService` from `telos/service` with `defineModule` from
`telos/module`, rename `services` to `modules` in `defineApplication`, and
rename each `*.service.ts` file to `*.module.ts`. An older app that still uses
`new Service("name")` moves to `defineModule({ name: "name", endpoints: { ... }, ... })`,
lists its resources, and adds the module to `defineApplication({ name, modules: [...] })`.
There is no fallback to filename-based discovery.

### Runtimes

By default an application deploys one runtime, named `application`, that
holds every module. Name runtimes to deploy modules as separate services:

```ts
export default defineApplication({
  name: "notes",
  modules: [notes, stats],
  runtimes: { notes: [notes], stats: [stats] },
});
```

Each runtime is its own service: on AWS, its own Lambda with its own role,
logs, memory, and timeout, holding only the code of its modules. Every module
belongs to exactly one runtime. The application still deploys as one unit at
one commit.

Module code does not change. A call through a generated client to a module in
another runtime crosses to that runtime and returns the same result, or throws
the same error, as a local call. The call goes over the trusted control path
(on AWS, one Lambda invoking the other), never a public route. Every runtime
answers every typed route, passing on the ones another runtime holds, and web
apps reach the first runtime listed. `examples/notes` is built this way.

Limits to know:

- A raw endpoint is served only by the runtime that holds it.
- Request context such as headers and cookies is not carried across a call
  between runtimes.
- All runtimes share the jobs queue, and each runs only the background
  commands of its own modules.
- The local provider cannot run background commands in an application with
  several runtimes. `telos dev` and tests run every module in one process and
  are unaffected.

### Compiler validation

Compilation checks statically reachable resource declarations from registered
endpoints and resources, including helpers and literal dynamic imports used by
port adapters. A database, port, repository, query, or secret reached this way
must be explicitly registered. Registration determines ownership even when the
resource is referenced by another module. Unused exports are not automatically
registered. Dependency analysis is conservative: it follows function bodies and
literal adapter imports without evaluating branches; computed dynamic imports
and dependencies supplied at runtime cannot be resolved statically.

Exposed routes must have distinct methods and path shapes: `GET /notes/:id`
and `GET /notes/:slug` conflict. Every named path parameter must be a required
request field, including when a handler has no input parameter.

The compiler reports independent declaration, contract, import-rule, and
TypeScript errors together with diagnostic codes and source locations.
`CompilationError.diagnostics`, exported by `@telos/compiler`, provides the same
information as structured data. TypeScript checking covers application modules
loaded by compilation; retain the workspace type check for tests and separate
frontend projects. Invalid syntax or an unreadable application root may prevent
later checks from running.

Generated files are supplied in memory during checking, so module calls can
be checked on a clean checkout and stale generated clients do not hide errors.
Generation writes files only after validation succeeds. Parsed source files are
reused across the compilation passes; type checking can still make generation
slower than contract extraction alone.

### Sibling handlers

Keep substantial business orchestration in a sibling handler and leave endpoint
configuration in the API declaration. Small handlers can stay inline:

```text
features/placeOrder/
  placeOrder.api.ts       # Registration, input schema, HTTP and queue policy
  placeOrder.handler.ts   # Domain checks, repositories, transactions, outcomes
  placeOrder.schema.ts    # Shape and format validation
  placeOrder.test.ts
```

```ts
// restock.api.ts
import { api } from "telos/api";
import { handleRestock } from "./restock.handler.ts";

export const restock = api(
  {
    mode: "command",
    background: { mode: "required", maxAttempts: 5 },
    errors: { productNotFound: 404, invalidQuantity: 422 },
  },
  handleRestock,
);
```

A handler is an ordinary exported function with an explicitly typed input; no
additional declaration or module registration is needed. When an input schema
transforms values, type the handler parameter with
`InferOutput<typeof inputSchema>` from `telos/api`. Use type-only imports so the
handler does not load the schema merely for its types. Outcomes can be imported
from `telos/support`. Contracts and architecture checks follow the handler just
as they follow inline functions. The shop's four commands demonstrate this layout.

Handlers are private implementation details of their registered endpoints.
Other production endpoints and resources must use the generated client, including
`.enqueue()` when required. `TELOS_HANDLER_BOUNDARY` rejects statically reachable
references to another endpoint's handler, including through aliases and helpers,
and rejects registering the same handler under separate API declarations. Shared
business logic belongs in ordinary helpers called by each handler. Ownership is
based on the function passed to `api()`, not a `.handler.ts` suffix or directory.
Runtime-created callbacks cannot always be identified statically; this check is
not a security sandbox.

Tests may import a handler directly to exercise its outcomes. Test-only imports
are not production roots; test files reached by production code receive the same
checks as other code. Direct handler tests bypass endpoint input validation and
queue policy, so retain endpoint/integration tests for those behaviors.

### Transactions

`db.unitOfWork(fn)` runs `fn` in one transaction. Every call through the
handle inside `fn` uses that transaction; nothing is threaded. A nested call
joins the open transaction. A throw rolls back, and so does a returned `fail()`
outcome, which is still returned to the caller; any other value commits.
If a caught SQL error leaves the transaction aborted, the unit rejects instead
of reporting a successful commit. A lightweight query checks transaction health
before a successful commit or savepoint release; this adds one query per boundary.
`afterCommit(cb)` queues side effects to run once
the outermost unit of work commits, and never if it rolls back; outside a unit
of work it runs immediately. It is best effort and at most once: the callback
lives in the process, so a crash after the commit loses it, and an idempotent
replay does not run it again. Use it for effects you can afford to lose, such as
cache invalidation. For an effect that must happen, enqueue a background command
inside the unit of work (see [Background commands](#background-commands)).
Generated module clients refuse to be called
inside a unit of work, so a transaction is never held across a module call.
`isUniqueViolation(error, constraint?)` turns a constraint error into an
outcome instead of a 500.

To recover from a SQL error and continue, isolate the attempted operation with
`db.savepoint(fn)`. It requires an active unit of work on that database. A throw
or returned `fail()` rolls back only that savepoint; a successful result releases
it. Successful savepoint callbacks join the parent's `afterCommit` queue, and
rolled-back savepoint callbacks are discarded. They never run before the outer
commit. Nested savepoints work; await sibling savepoints sequentially and do not
access another database from a savepoint. A plain nested `unitOfWork` still joins
the transaction and does not isolate failures. Database methods captured before
entering the savepoint retain their earlier connection; access the handle inside
the callback.

```ts
await db.unitOfWork(async () => {
	const result = await db.savepoint(() => productRepository.insert(draft));
	if (!result.ok) return productRepository.find(draft.id);
	return result.value;
});
```

```ts
db.unitOfWork(async () => {
	const [row] = await db.insert(notes).values(draft).returning();
	await afterCommit(() => notifications.notify({ kind: "noteCreated", noteId: row.id }));
	return ok(toNote(row));
});
```

### Repositories

`repository()` declares a typed data-access object over one table: `find`,
`insert`, `update`, and `delete` derived from the Drizzle table, an entity
mapping, declared constraints that surface as `fail()` outcomes instead of
500s, and hand-written methods in Drizzle. Every call joins the enclosing unit
of work. Custom queries stay hand-written; the helpers only map rows.

```ts
export const productRepository = repository("Products", {
	database: db,
	table: products,
	entity: { fromRow: toProduct },
	constraints: { products_sku_unique: { kind: "skuTaken", unique: ["sku"] } },
	methods: (q) => ({
		bySku: (sku: string) => q.one(db.select().from(products).where(eq(products.sku, sku))),
	}),
});
```

`productRepository.fake({ defaults, methods })` gives an in-memory
implementation for unit tests, enforcing the declared unique constraints.
`repositoryContract()` from `telos/testing` runs one set of cases against both
the database-backed repository and the fake, which is what keeps the fake
honest.

### Readers

`reader()` declares read-only database access that returns a projection tailored
to a use case. The returned data is its read model. A module query (`mode: "query"`)
may call one reader, combine several readers, or use no database at all.
`r.db` is the handle's read-only face, so a reader cannot write, by type. Readers join the enclosing unit of
work, so a command that reads then writes sees its own pending changes.

```ts
export const listOrdersReader = reader("ListOrders", { database: db }, (r) =>
	async (status?: OrderStatus): Promise<OrderSummary[]> =>
		r.rows(r.db.select().from(orders).where(status ? eq(orders.status, status) : undefined), toSummary),
);
```

The rule that makes these three declarations worth having: a use case touches
data only through a repository, a reader, or a port. Repositories answer by
identity and write; readers return use-case-specific projections; ports reach outside.
Put a reader beside the one feature that asks it, or under `database/readers/`
when shared. The catalog lists all three per module. The compiler enforces
the rule by following each endpoint's value dependencies and stopping at
registered repository, reader, and port boundaries. Drizzle symbols and schema
values declared in a database's `schema` option are recognized regardless of
their paths. `db.unitOfWork()` remains available for transaction coordination;
its callback is checked like the rest of the endpoint.

The persistence API was renamed from `query()` / `telos/query` to `reader()` /
`telos/reader`. Update module registration from `queries` to `readers`, rename
`*.query.ts` to `*.reader.ts`, and regenerate clients and catalog baselines.
API `mode: "query"` is unchanged. There is no deprecated SDK alias for the old
persistence name.

### Domain

Domain code is ordinary TypeScript: entity types, invariants, and computations
imported directly where they are used. It needs no module registration or
special filename. The compiler follows domain helpers reached by endpoints and
enforces the same data-access boundaries as for any other helper. It does not
apply a separate module-wide purity rule or check unused domain exports merely
because they live in a `domain/` directory.

Invariants return outcomes, use cases pass them through, and the endpoint's
`errors` table gives each kind a status:

```ts
// domain/order.ts
export function cancellable(order: Order): Outcome<Order, "alreadyCancelled"> {
	return order.status === "cancelled" ? fail("alreadyCancelled") : ok(order);
}

// features/cancelOrder/cancelOrder.api.ts
const allowed = cancellable(order);
if (!allowed.ok) return allowed;
```

Repositories and readers import domain types and map rows to them; the domain
never sees a row. Adding a failure kind to an invariant is a build error until
every endpoint that can return it declares a status.

### Secrets

`secret("Name")` declares a secret by name, registered in its module's
`secrets` array; values are
never in code. Call the handle where the value is needed, inside an adapter
factory or a use case, never at module scope. Under `telos dev` the value comes
from `.telos/local/secrets.json`, written by `telos secret set <Name>` and
never committed; `telos dev` warns at startup about declared
secrets with no local value. Under `telos test` every secret resolves to
`telos_test_<name>` unless a test passes `secrets` to `useTestApp` or
`constructAdapter`. Deployed environments will receive provider bindings. The catalog
lists secret names per module, never values, and the gaps report shows
secrets no test read.

### Web apps and the browser client

A web app is a directory with its own build tool, registered in the application's
`webApps` array. Set `directory` relative to the application root to place its
declaration anywhere; omitting it defaults to the declaration's directory. It reaches the API only through the generated
`~telos/browser` client, whose types are emitted from the wire schemas, so the
browser bundle never imports server code. Error envelopes come back as
`ApiError` with the declared kind as `code`. Under `telos dev` the web app's dev
server runs beside the API with `TELOS_API_URL` and `TELOS_API_PREFIX` in its
environment; its proxy maps the prefix to the API, so the browser talks to one
origin and no CORS is involved.

```ts
configureBrowserApi({ baseUrl: "/api" });
const order = await shop.placeOrder({ customerEmail, lines });   // throws ApiError("insufficientStock") on 409
```

Headers can be supplied by a synchronous or asynchronous function, evaluated
for every call. Generated calls accept per-request headers and an `AbortSignal`:

```ts
configureBrowserApi({
	baseUrl: "/api",
	headers: async () => ({ authorization: `Bearer ${await getToken()}` }),
});
await shop.getOrder({ id }, { signal: controller.signal, headers: { "x-request-id": requestId } });
// A no-input endpoint takes options as its only argument:
await shop.listProducts({ signal: controller.signal });
```

Configuration calls replace the previous configuration. Per-client configuration
overrides global configuration, including its header source. The request's JSON
content type overrides configured headers, and per-call headers override both,
case-insensitively. Per-call headers never mutate the shared configuration.
Aborts remain transport aborts, not application failures.

`InputOf` and `OutputOf` are exported from both `telos/api` and `telos/browser`.
They work on declarations and generated clients, including enqueue-only clients;
`OutputOf` is the endpoint result, not a job receipt. `InputOf` is `void` for a
no-input endpoint.

```ts
import type { InputOf, OutputOf } from "telos/browser";
type OrderInput = InputOf<typeof shop.getOrder>;
type Order = OutputOf<typeof shop.getOrder>;
```

### Response headers from typed endpoints

Set headers without switching to raw mode or losing validation, generated
clients and OpenAPI:

```ts
import { setResponseHeader, appendResponseHeader } from "telos/request";

export const login = api(
	{ mode: "command", expose: true, method: "POST", path: "/login" },
	async (input: LoginInput) => {
		const session = await authenticate(input);
		setResponseHeader("set-cookie", session.cookie);
		appendResponseHeader("set-cookie", "theme=dark; Path=/");
		return { userId: session.userId };
	},
);
```

`setResponseHeader` replaces a value; `appendResponseHeader` retains multiple
values, including separate cookies. Headers are scoped to the active HTTP
response, shared by nested in-process calls, and applied only on success (also
on a 204 response). Outside that scope, or after the handler finishes, both
helpers are no-ops. A failed endpoint discards collected headers. Raw handlers
continue to own their `Response`. Dynamic headers are not added to OpenAPI's
static schema.

### Refining requests with a schema

The handler's parameter type is the request contract by default. When a
request needs rules a type cannot express, such as an email format or a
length limit, pass a [Standard Schema](https://standardschema.dev) (Zod,
Valibot, ArkType) as `input`. The compiler takes the wire contract from the
schema's input type, and every call, over HTTP or in-process, is validated with
the schema after the wire check; issues come back as `bad_request` with
`$.path` details. The handler receives the schema's output, so transforms such
as `trim()` apply. Keep business rules in the domain; schemas are for shape and
format.

```ts
export const placeOrderInput = z.object({
	customerEmail: z.email(),
	lines: z.array(z.object({ productId: z.uuid(), quantity: z.number() })),
});

export const placeOrder = api({ mode: "command", ..., input: placeOrderInput }, async (input) => ...);
```

Import Zod as `import * as z from "zod"`; its `z` re-export does not surface
under Vitest's module transform.

### Failure modes

A handler may return a plain value, or an `Outcome` built with `ok(value)` and
`fail(kind, message?)`. Each `fail` kind is declared in the endpoint's `errors`
table with its HTTP status:

```ts
export const get = api(
	{ mode: "query", expose: true, method: "GET", path: "/notes/:id", errors: { noteNotFound: 404 } },
	async (input: { readonly id: string }) => {
		const [row] = await db.select().from(notes).where(eq(notes.id, input.id));
		return row ? ok(toNote(row)) : fail("noteNotFound", `Note ${input.id} not found`);
	},
);
```

Callers see the unwrapped `ok` value; a `fail` becomes an `ApiError` whose `code`
is the kind and whose status comes from the table, over HTTP and through the
generated client alike. The compiler fails the build if the handler can return a
kind that is not in the table, or the table lists a kind the handler never
returns. OpenAPI lists each status with its kinds.

Options and error tables can be shared through `const` declarations, imports,
shorthand properties and object spreads. The compiler resolves these without
executing application code. Values must still resolve to literals; calls,
mutable `let` references, computed keys, cycles and duplicate keys (including
spread overrides) are rejected. The `input` schema remains an expression, not
a literal. Keep shared constants immutable at runtime.

```ts
const orderErrors = { unauthorized: 401, orderNotFound: 404 } as const;
const readRoute = { mode: "query", expose: true, method: "GET" } as const;
export const getOrder = api(
	{ ...readRoute, path: "/orders/:id", errors: orderErrors },
	getOrderHandler,
);
```

The two-way error-table check still applies to every endpoint using a shared
table. Callers can narrow a caught error to the endpoint's failure kinds using
`failureOf`, exported from `telos/api` and `telos/browser`:

```ts
try {
	await shop.placeOrder(input);
} catch (error) {
	const failure = failureOf(shop.placeOrder, error);
	if (failure?.code === "insufficientStock") showOutOfStock();
	else throw error;
}
```

The narrowed code includes declared kinds and framework codes such as
`bad_request`. Other exceptions and undeclared codes return `undefined`;
`details` remains `unknown`. This checks the error class and allowed code, not
which operation originally threw it. Declarations infer kinds from their error
table, which the compiler checks against the handler; regenerate clients after changes.
An explicitly widened `ApiEndpoint<I, O>` retains broad codes for compatibility;
use inference or `ApiEndpoint<I, O, Kinds>` to preserve precise kinds.

### Ports

A port is a named slot for one implementation of an interface, chosen by the
environment. The `*.port.ts` file holds the interface and the `port()`
declaration; each adapter is a sibling file named by what it is, never by mode:

```
notifications.port.ts        Notifier interface + port() declaration
notifications.webhook.ts     WebhookNotifier
notifications.console.ts     ConsoleNotifier
notifications.recording.ts   RecordingNotifier
```

The host constructs `local` under `telos dev`, `test` under `telos test`, and
`default` otherwise, falling back to `default` when a mode is not given. Each
factory loads its adapter with a dynamic import, so the other modes never
evaluate it. Application code imports the handle and calls it directly; there
is no container to resolve from. Ports fit both outside systems and internal
components that need swapping, such as a clock or an ID generator.

```ts
export interface Notifier {
	notify(event: NoteEvent): Promise<void>;
}

export const notifications = port<Notifier>("Notifications", {
	default: async () => new (await import("./notifications.webhook.ts")).WebhookNotifier(url),
	local: async () => new (await import("./notifications.console.ts")).ConsoleNotifier(),
	test: async () => new (await import("./notifications.recording.ts")).RecordingNotifier(),
});
```

Adapters import the interface from the port file with `import type`; that
cycle is erased at compile time. If a port outgrows three or four adapters,
move them to an `adapters/` directory beside it with the same short names.

A test that wants to inspect or steer a port passes its own instance:

```ts
const recorder = new RecordingNotifier();
const app = await createTestApp({ ports: { Notifications: recorder } });
```

Use ports where a fake is the only way to test. Talk to databases directly;
tests already get a real one.

### Invoking operations from the CLI

Every registered non-raw endpoint can be invoked by its module address. It does
not need HTTP exposure or a feature-specific CLI adapter:

```sh
bun telos invoke --list
bun telos invoke shop.restock --help
bun telos invoke shop.restock --input adjustment.json
printf '%s' '{"adjustmentId":"<request-uuid>","id":"<product-uuid>","quantity":5}' | bun telos invoke shop.restock --input -
```

Output is a JSON envelope: `{ "ok": true, "value": ... }` or
`{ "ok": false, "kind": "invalid|rejected|failed", "error": ... }`. Exit codes are
0 for success, 1 for a business rejection, and 2 for invalid input or execution
failure. `--help` on an operation returns its compiled request/response contract.
Input validation also applies to generated in-process clients.

Without `--env`, or with `--env local`, invocation uses the local development
state. A running dev host is contacted through a user-only Unix socket; otherwise
the command boots and disposes the host itself. This prevents concurrent opens
of the embedded databases. Invocation does not start a background worker.

`--env <deployed-environment>` invokes the deployed bundle through its runtime
provider. The local provider uses its running host or boots its release. AWS uses
IAM-authenticated Lambda Invoke, requiring `lambda:InvokeFunction` permission on
the runtime; it never exposes operator invocation through the public function
URL. Older deployments must be redeployed to record their invocation binding.
An invocation has no incoming HTTP headers; existing application authorization
checks still apply. The CLI currently needs a locally available deployment plan
and access to the workspace receipt.

### Background commands

Enable background execution on an existing command:

```ts
export const restock = api(
  {
    mode: "command",
    background: { maxAttempts: 5 },
    errors: { productNotFound: 404, invalidQuantity: 422 },
  },
  async (input: { id: string; quantity: number }) => {
    // Existing handler, unchanged.
  },
);
```

`background.mode` controls whether direct execution is allowed:

- `"optional"` (the default): both `shop.restock(input)` and `.enqueue(input)` are available.
- `"required"`: the generated client exposes only `.enqueue(input)`. Direct runtime
  calls, including CLI invocation without `--background`, fail with
  `queue_required` (409). The worker has a separate execution path; nested direct
  calls from a running job still cannot bypass another command's queue.

For example, use `background: { mode: "required", maxAttempts: 5 }` for a command
that must always go through background delivery. Required commands cannot declare
`expose: true`; compilation rejects a direct HTTP route. To accept requests over
HTTP, declare a separate endpoint that calls the required command's `.enqueue()`
and returns its job receipt. Queued execution still does not promise FIFO ordering,
per-entity serialization, or exactly-once business effects.

The generated server client gains `shop.restock.enqueue(input, { key })`.
It validates the request and durably stores the original wire input before
returning `{ id, operation }`. The optional submission key deduplicates requests
for that operation; reusing a key with different input or a different contract
fails. Queries, raw endpoints, and commands without `background` have no enqueue
method. Browser clients do not expose enqueue automatically.

```sh
bun telos invoke shop.restock --input adjustment.json --background --key shipment-42
bun telos jobs list
bun telos jobs list --failed
bun telos jobs inspect <job-id>
bun telos jobs retry <job-id>
bun telos jobs drain
bun telos jobs prune --before 2026-01-01T00:00:00Z
```

These commands also accept `--env`. `drain` processes up to 100 currently ready
jobs; it does not wait for delayed retries. `retry` only accepts failed jobs and
resets their attempt budget. `prune` removes terminal jobs older than the cutoff,
including their submission keys. Retention is explicit: jobs are kept until
pruned. Job inspection includes results, attempt counts, timestamps, and errors.
Treat those records as application data when assigning operator access.

Telos provisions a framework-owned database named `TelosJobs` when any command
opts in; that name is reserved. The catalog and deployment plan include it, so
outside the local provider it needs a resource like any other declared
database. Locally it uses persistent PGlite; deployed providers use
PostgreSQL. The local/dev host polls automatically. AWS provisions
an EventBridge schedule that drains ready jobs once per minute in the existing
Lambda runtime. Each job must fit that runtime's configured invocation timeout;
this first implementation is intended for short background commands, not long
running workflows.

Execution is **at least once**. Expiring leases recover crashed workers, and
lease tokens prevent stale workers from overwriting newer completion records.
Unexpected failures retry with exponential backoff from 1 second to 60 seconds,
up to `maxAttempts` (default 5, range 1–100). Validation failures and business
rejections are terminal, regardless of their HTTP status mapping. Jobs whose
operation contract has changed are failed for inspection rather than executed
against an incompatible contract.

Submission deduplication does **not** make business effects exactly once. A
worker can commit business changes and crash before recording completion.
Handlers that must tolerate this need business-level idempotency; external
systems should receive idempotency keys.

**Enqueue inside a unit of work is transactional.** Declare the database with
`outbox: true` and generate its migration (`telos db make-migration`), which
adds the reserved `telos_outbox` table. `.enqueue()` inside `db.unitOfWork` then
writes the job into the open transaction: it commits with the business data and
disappears with a rollback, a returned `fail()`, or a rolled-back savepoint.
After the commit Telos moves the job to `TelosJobs`, and the worker repeats that
hand-off before every drain, so a crash between the commit and the hand-off
delays the job but cannot lose it. The outbox entry's ID is the job ID, which
makes a repeated hand-off harmless.

```ts
await db.unitOfWork(async () => {
	const order = await orderRepository.create(input, lines);
	await shop.announceOrder.enqueue({ event: { kind: "orderPlaced", orderId: order.id } });
	return ok(order);
});
```

This is the durable counterpart of `afterCommit`: use it for notifications,
webhooks, and anything else that must follow a committed change. Two things
differ from enqueueing outside a unit of work. A submission key that already
identifies a different request cannot be rejected, because the caller's
transaction has committed by the time the queue sees it; the earlier job is kept
and the mismatch is logged. And enqueueing inside a unit of work on a database
without `outbox: true` is an error that names the fix.

Tests have no polling worker. Use `await app.jobs.drain()` to execute ready jobs,
or `await app.jobs.drain({ includeDelayed: true })` to exercise retries without
sleeping, then inspect with `app.jobs.inspect(id)`. Jobs reset between tests.
`currentJob()` from `telos/jobs` exposes the ID, operation, and attempt during
background execution. The shop's restock feature demonstrates this API.

### Transactional idempotency

Opt a database into the framework-owned ledger, then generate and deploy its
migration with `telos db make-migration` and the normal migration workflow:

```ts
const db = database("Shop", {
  schema,
  migrations: "./migrations",
  idempotency: true,
});
```

This adds `telos_idempotency` to that database's migration schema. The name and
schema export key `telosIdempotency` are reserved for the framework. The ledger
lives alongside business data, not in the queue database.

```ts
return db.unitOfWork(
  {
    idempotency: {
      operation: "shop.restock",
      key: input.adjustmentId,
      input: { id: input.id, quantity: input.quantity },
    },
  },
  async () => {
    // Validate domain rules and update stock through repositories.
    return ok(updatedProduct);
  },
);
```

The feature chooses a stable operation name, a nonempty string key, and the input
that identifies the action. Concurrent calls with the same operation/key share
one committed result. Object property order does not affect input comparison;
array order does. A different payload returns the typed `idempotencyConflict`
failure; declare it in the endpoint's errors table (typically 409).

The callback, successful result, and request claim commit in one transaction.
Exceptions and returned `fail()` outcomes roll back and leave the key available
for retry. Replays skip the callback and its `afterCommit` effects. The first call
and later replays return JSON values: inputs and successful results must contain
only null, booleans, strings, finite numbers, arrays, and plain objects. Dates,
classes, bigint, undefined (including `ok()` with no value), and cycles are rejected;
use an explicit JSON value such as `ok(null)` for an empty success. A non-JSON
success rolls back its database changes.

Idempotent units of work must be outermost; nesting one in another unit of work
is rejected. Ordinary `db.unitOfWork(callback)` remains unchanged and may be used
inside the idempotent callback. Keep the business changes in this database;
transactions spanning databases and external effects are not made atomic by this
primitive. Query execution cannot use an idempotent unit of work.

Records persist until explicitly removed by the application; there is no automatic
expiry or pruning API. Removing a record permits that key to execute again. Keep
operation names and successful result shapes compatible with retained records,
or migrate those records alongside code changes. Queue submission deduplication
remains separate from this business-level protection.

### Query effects and business retries

`mode: "query"` is read-only for framework-managed operations. The compiler
reports `TELOS_QUERY_WRITE` for statically identifiable repository/database writes,
command calls, and queue submissions reachable from a query. Runtime checks also
reject database mutation methods, raw SQL `execute`, command/raw endpoint calls,
enqueue, and `afterCommit` callbacks in a query's execution context. Queries can
call other queries and read repository methods. Arbitrary ports and external
libraries remain opaque: these checks are not a sandbox for external effects.

The shop's `reports.salesSummary()` only reads. To persist a report, invoke
`reports.recordSalesSnapshot()` (`POST /reports/sales/snapshots`); that command
reads the summary and writes the snapshot.

The shop requires a UUID `checkoutId` for `placeOrder` and a UUID `adjustmentId`
for `restock`. Generate one per intended business action and reuse it when
retrying that action, whether directly or through separate queue jobs:

```ts
const input = { adjustmentId: crypto.randomUUID(), id: productId, quantity: 5 };
await shop.restock(input);
await shop.restock.enqueue(input); // Same adjustment; does not add stock twice.
```

A framework-owned idempotency record, the stock/order changes, and the successful
response commit in one transaction. Repeating an ID with the same payload returns
the original response; changing its payload produces `idempotencyConflict` (409).
A failed transaction does not consume the ID. The migration preserves requests
from the previous shop-owned ledger. Request records are retained
indefinitely, independently of queue pruning. Cancellation uses a conditional
status update in its transaction, so concurrent cancellations restore stock once.

The browser retains the checkout ID while retrying an unconfirmed request on the
same page; it does not persist that ID across reloads. Order notifications are
enqueued inside the order's unit of work (`shop.announceOrder`), so they commit
with the order and are delivered at least once; receivers dedupe on the order
and event kind.

Run the independent-connection PostgreSQL concurrency tests against a **disposable**
database (the suite clears its tables):

```sh
cd examples/shop
TELOS_TEST_POSTGRES_URL=postgres://localhost/telos_test bun telos test postgres-concurrency
```
