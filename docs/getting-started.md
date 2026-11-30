# A new project, start to finish

Code declares what the application is made of. Telos Console decides where it
runs, holds the project's databases as resources, and performs hosted
deployments. Local development stays on your machine.

## 1. Develop locally

Use `telos dev` and `telos test` to work locally. For a local deployment, run
`telos deploy --env local` followed by `telos serve --env local`. Use
`telos setup` to configure local secrets and run preflight checks.
Commit the application, migrations, provider dependencies, and Bun lockfile to
GitHub. The project's name must match the name in `telos.app.ts`.

## 2. Create the workspace

From the application directory, with your AWS credentials available:

```bash
telos workspace connect aws --region us-east-2
telos console install
telos login
```

The workspace owns a versioned S3 bucket, encryption key, console, and scheduled
worker. The connection saves the workspace binding in `.telos/workspace.json`
for this checkout. Manage hosted environments in the console.

Console installation and upgrades remain CLI operations because they bootstrap
the system that performs other deployments. Use `telos console upgrade` when
installing a newer version.

## 3. Connect GitHub and your accounts

Open **Workspace → Connections**. Create and install the GitHub App on
the repositories you want Telos to manage. Add any additional AWS accounts,
Neon keys, or Cloudflare tokens there. These belong to the workspace; environments
select them by name. Custom application secrets can still belong to an
environment, or to a project so every environment reads them.

The GitHub App needs Contents and Pull requests write access, Checks write
access, and Administration write access for branch protection. Existing Apps
need these permissions added and accepted on their installation.

## 4. Create a project and branch environment

Choose a repository, its application directory, and the declared application
name. A project can also start with no repository: it then only holds
resources, and a repository can be connected later in project settings.

Create an environment such as `production`, following the exact branch
`main`. Choose its AWS connection and region. Deployment starts in manual mode;
enable automatic deployment when ready to follow that branch.

Open Overview. Telos reads the requirements of that exact commit before any
application infrastructure is created: the declared runtimes, web
apps, databases, and secrets. Set the required secrets. Overview lets you
change what individual services (runtimes and web apps) run on before the first
deployment, including memory and timeout for AWS runtimes even when their
provider is inherited. Databases are set up separately, in the next step.

## 5. Create the databases

The deploy creates no database. Each database the application declares needs
a resource in the environment first. Open the environment's **Resources** tab
and add a database for each declared name: its name, where it runs (Neon or
AWS), the account, and the region. The worker creates it in that account and
the tab shows its status. The same from the application directory:

```bash
telos resource create database Shop --env production --on neon --region aws-us-east-2
```

To use an external database, one you already run, choose "An external
database" and give its connection URL, or pass `--on external` to the command.

A declared name is answered by the resource of the same name. To use a
resource with another name, set the binding in the database's drawer on the environment's canvas, or drag a line from the runtime to it. A new
environment can instead copy another environment's resources; each copy
starts empty on the same provider.

Deploy once every declared database has a ready resource. A deploy with a
missing or unready one stops before changing anything.

## 6. Enable previews

Enable PR previews in the environment settings and choose a lifetime, a
maximum count, and fresh or forked databases. Each preview gets its own
instance of each bound resource on its first deploy, so the base
environment's resources have to be ready first. A database's drawer on the canvas (Previews) can set a
different rule for one database: copy with data, start empty, or share the
base environment's own instance. Under environment settings, **Domains**
configures a preview URL pattern such as
`https://{stage}.preview.example.com` and its Route 53 or Cloudflare provider.
Deploy the base environment to provision shared preview routing before creating
previews. Permanent environments currently use provider-generated URLs.

## 7. Review a pull request

Use **Enable branch protection** in the environment settings. Telos adds a
repository ruleset requiring GitHub code review and each connected project's
Telos approval check. Existing repository rules remain in place. Reapply this
when adding another project for the same repository and branch. GitHub must
support repository rulesets for that repository.

Open a same-repository, non-draft PR into the environment's branch. The worker
checks GitHub about once a minute, runs the application's tests, and deploys
`pr-<number>`. **Pull requests** in the console shows the preview, recorded resource
declaration changes, migrations, secrets, deployment history and log links,
expiry, and cleanup status. Use GitHub for code
comments and code review, then approve the running preview in Telos and merge.

Approval applies to one commit, settings revision, and deployment. A new push,
a settings edit, a retry, or preview removal requires another review. Automatic
deployment follows the merged branch head. Closing the PR or reaching the
preview lifetime schedules cleanup.

The displayed declaration comparison is not a dry-run infrastructure plan and
does not make database migrations reversible. Merging still depends on GitHub's
required reviews and checks.

## Upgrading an existing project

- Upgrade the console and the Telos CLI packages used by each repository. The
  worker needs the CLI's frozen-snapshot and `catalog --record` requirements support.
- Link each project to GitHub. Give every hosted environment an exact branch;
  remove `previews.branches` patterns.
- Move environment-scoped provider credentials to workspace connections and select
  their IDs. Remove inline profile, role, account, and API-key secret options
  from hosted settings. Application secrets remain supported.
- Remove old GitHub Actions workflows that deploy with the CLI. Hosted CLI
  mutations now direct you to the console; reads and local workflows remain.
- Configuration documents are upgraded to version 5 when read. The
  `resources` field becomes `services`. A version 3 document's database
  entries under `resources.databases` are dropped and the console keeps a
  copy of the document as it was. The upgrade itself changes no database,
  but the next deploy of that environment removes the databases its earlier
  deploys created, with their data, because they are no longer part of the
  application. Create each one as a resource first, and copy across any
  data you want to keep before deploying.
- Finish legacy jobs and bulk cleanup before upgrading. The first worker pass
  migrates old records once, preserving history and backing up old configuration.
  Active frozen deployments retain their original inputs. Old attempts without
  frozen inputs cannot be retried. Make a
  console deployment before using console teardown on an older environment.
