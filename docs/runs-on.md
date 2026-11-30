# What each service runs on

Code declares what an application is made of. When deployed, the application
is a set of services: its runtimes, which run the code's modules, and its web
apps. An environment's configuration says what each service runs on. A
database is not a service: it is a resource of its own, covered below.

The rule has two parts and no third:

- `provider` runs every service the environment has.
- `services` runs a declared runtime or web app on something else, by kind
  and name.

```json
{
  "version": 5,
  "environments": {
    "prod": {
      "provider": { "aws": { "region": "us-east-2" } },
      "services": {
        "webApps": {
          "Shop": { "aws": { "region": "us-east-1" } }
        }
      }
    }
  }
}
```

Resolution for a service is `services[kind][name]`, else
`provider`. Entries are keyed by kind first because names are only unique
within a kind: the shop example has a database and a web app both called
`Shop`.

The same shape exists in `telos.config.ts` for apps that keep environments in
code:

```ts
prod: {
  provider: aws({ region: "us-east-2" }),
  services: { webApps: { Shop: aws({ region: "us-east-1" }) } },
}
```

## Databases are resources

A database is infrastructure the project owns apart from any commit. It is
created on purpose, in a connected provider account, and an environment's
instance stays until it is deleted on purpose, whether it was forked or
started empty: redeploying or removing the application leaves it. A
resource has one name in the project and one instance per environment.

```
telos resource create database Shop --env prod --on neon --region aws-us-east-2
```

The console does the same on the environment's canvas.

`--on external` records an external database, one you already run, instead
of creating one.
It prompts for the Postgres connection URL, or reads it from stdin. Telos
keeps the URL sealed and leaves the database alone: deleting the resource
only forgets it, and every preview uses the same database. Running the
command again for the same name replaces the URL.

The application declares the databases it needs by name. A binding says which
resource answers each name in an environment. With no entry, a declared name
is answered by the resource of the same name:

```json
"prod": {
  "provider": { "aws": { "region": "us-east-2" } },
  "bindings": { "databases": { "Reports": "Analytics" } }
}
```

Here `Shop` binds to the resource `Shop` and `Reports` binds to the resource
`Analytics`. A deploy creates no database. It reads the connection of each
bound resource and fails, before anything is changed, if one is missing or
not ready.

`services.databases` is not accepted. Validation
rejects it and points to `telos resource create`.

The one exception is a provider that runs a whole environment by itself, such
as `local`: it keeps its own databases and needs no resources created. Its
receipt records each such database as realized by the stage
(`realizedBy: "stage"`), answered by no resource instance, so it neither
holds nor protects one.

## Earlier documents

Documents are upgraded when read:

- Version 2 could say `"databases": { "neon": {} }` to put everything of
  a kind on one provider. Each such provider becomes an entry for every
  declared name of that kind, and a bare `resources.Shop` goes under
  every kind that declares `Shop` and that the provider can run. This needs
  the application's declared names. The console has them once the project
  has deployed; the CLI has them from the build. Until then such a document
  is held, and the console says so.
- Version 3 put databases under `resources.databases`. Those entries
  are dropped; everything else, including `bindings`, is kept. The console
  keeps a copy of the document as it was. The upgrade itself changes no
  database, but the next deploy of that environment removes the databases
  its earlier deploys created, with their data, because they are no longer
  part of the application. Create each one as a resource first, and copy
  across any data you want to keep before deploying.
- Version 4 called the `services` field `resources`. The field is renamed
  and nothing else changes.

## What stays fixed

- **Code owns existence, configuration owns what things run on and bindings.**
  An entry or binding must name something the application declares, under
  the right kind. The console checks this against the catalog the workspace
  keeps when the document is saved, and the CLI checks it again on deploy. An
  entry for something that no longer exists is an error, not silently
  ignored.
- **One environment, one Pulumi program for the application.** Runtimes
  realize first, then web apps. Within a kind, services are grouped by
  provider and each provider is asked once, with a plan that holds only its
  services. Each database resource lives in a stack of its own.
- **Receipts record a provider per service and database**, and for each database the
  resource it was bound to.

## What providers see

A provider's `realize`, `preflight`, and `requiredSecrets` get the slice of
the environment it owns, by name. The environment's own provider keeps plain
resource names; a provider used beside it for some services of a kind gets
a short, stable `group` tag to keep two instances of one provider apart.

The environment's `details` output is keyed by provider name. When two
providers contribute, keys are prefixed with the provider.

## Previews

A preview runs on what its base environment runs on, with the same bindings,
and cannot set its own. For each bound resource it either owns an instance
or shares its base environment's. It owns one by default: a fork of the base
environment's instance, or a fresh one, according to the base environment's
`previews.data` (`fork` or `fresh`), removed with the preview. It shares the
base's own instance where `previews.databases` says `share` for that
resource, and always when the base's is an external database; nothing is
made for it then, and nothing of it is removed with the preview. The
decision is made on the deploy that first needs it, recorded on the preview,
and kept. The base environment's instance has to be ready when the preview
shares it, and when the preview's own instance is still to be made or
finished; a preview whose own instance is already ready deploys whatever
state the base's is in. Those settings are read only where the preview's
resource instances are decided; the providers that realize the preview's services never see it, and
a database provider forks only the instance it is asked to (on Neon, a
branch of the project that instance's record names, from that instance's
own branch). A provider that cannot fork, such as AWS RDS, starts the
instance empty, and the instance is not recorded as a fork.

## Console

An environment's Overview lists the application's services with where each
runs now and where it will run next, then the databases it declares. Opening
a service shows what it runs on and lets it be moved, with a connection and a
region. Saving writes `services.<kind>.<name>`; choosing "Same as the environment" removes it. A
database shows the resource bound to it and that resource's status. It is
created, bound, and removed on the environment's canvas.

## Limits worth knowing

- Mixing runtime providers inside one environment is allowed by the schema
  but the shared preview front door assumes one hosting shape per
  environment.
- A provider that deploys a whole environment by itself (one that deploys
  outside Pulumi, like `local`) cannot be combined with any other provider.
