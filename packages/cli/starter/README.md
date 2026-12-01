# Notes starter

A small Telos app with a database, a typed API and a Vite frontend.

```sh
bun install
bun run dev
```

Open http://localhost:5173. The frontend calls the generated browser client
through `/api`. The API defaults to port 3000, and local data persists under
`.telos/local`.

```sh
bun run test
bun run check
bun run build
bun telos make query notes.listRecent
```

The app is composed in `telos.app.ts` and discovers exported Telos declarations
under `notes/`. The create command validates a note
and saves it through a repository. The list query reads it through a registered
reader. Both the frontend and the tests use generated clients.

To evolve the database, edit `notes/database/schema/notes.ts`, then run
`bun telos db make-migration <name>` and `bun telos db migrate`. Commit the
generated SQL and snapshot together.

Try the deployable build locally with `bun telos deploy --env local` followed
by `bun telos serve --env local`. The starter API is open to callers. Add
authentication before deploying it to a public environment.

`vendor/telos/` contains the framework packages used to create this project.
Keep the archives with the lockfile so the project installs independently
of the original Telos checkout.
