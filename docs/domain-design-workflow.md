# Domain-First Design & Two-Agent Workflow

Telos treats the high-level domain model as a **compiler-defined slice of your TypeScript codebase** rather than a separate spec language or parallel `contract()`/`implement()` wiring layer. There is a single source of truth and zero sync tax—for both greenfield design and continuous refactoring of mature applications.

---

## Design Primitives

### 1. Anchored Contracts & Progressive Realization (`telos/api`, `telos/port`)
Use `type<T>()`, `unimplemented()`, progressive `errors`, and declarative `idempotency` directly on `api()` and `port()`:

```ts
import { api, type, unimplemented } from "telos/api";
import type { Order } from "~shop/domain/order.ts";

/** Refund a placed order once and emit orderRefunded atomically. */
export const refundOrder = api(
	{
		mode: "command",
		input: type<{ refundId: string; orderId: string; reason: string }>(),
		output: type<Order>(),
		idempotency: { key: "refundId" },
		errors: ["idempotencyConflict", "orderNotFound", "notRefundable"],
	},
	unimplemented("refund workflow"),
);
```

- **`input: type<T>()` / `output: type<T>()`**: Zero-runtime passthrough contracts that accept pure TypeScript interfaces from `domain/` (including branded primitives like `type OrderId = string & { readonly __brand: "OrderId" }`). Use `input: type<void>()` to mark a stub that explicitly takes no input. Upgrade `input` to a Standard Schema (Zod/Valibot/ArkType) whenever runtime refinements are needed.
- **Progressive HTTP exposure**: Omit `expose` (or leave `method`/`path` pending during design) and declare domain failures as a plain array `errors: ["orderNotFound", ...]`. When exposing over HTTP, add `expose: true`, `method`, `path`, and map each failure kind to an HTTP status in place.
- **`idempotency: { key, operation? }`**: Validated by the compiler against the request schema (required `string` field) and `errors` (must include `"idempotencyConflict"`). In handlers, call `db.unitOfWork(currentIdempotency(), async () => ...)` so operation strings are never duplicated. Pin `operation` explicitly when moving an endpoint across modules to keep existing retry keys valid.
- **`port<T>(name, unimplemented())` or `{ default: unimplemented(), test: ... }`**: Model external capabilities before building production adapters.
- **Deploy safety**: Full `telos check`, `telos build`, and `telos catalog` reject any remaining `unimplemented()` stubs or pending HTTP bindings.

### 2. Compiler-Enforced Module Boundaries (`telos/module`)

```ts
export default defineModule({
	name: "reports",
	dependsOn: [shop],
	pureDomain: true,
	endpoints: { salesSummary, recordSalesSnapshot },
	...
});
```

- **`dependsOn`**: Enforces that cross-module `~telos/clients` calls and static `import` / `import type` statements only target declared modules, and forbids reaching another module's private `database`, `repository`, `reader`, `port`, or `secret`.
- **`pureDomain: true`** (opt-in per module): Forbids Drizzle, I/O packages (`telos/database`, `telos/port`, `telos/clock`, etc.), `~telos/clients`, and infrastructure files inside `<module>/domain/`.

### 3. Behavioral Specs & Generic Port Doubles (`telos/testing`)
Write cross-use-case acceptance tests in `*.behavior.test.ts` files importing only `telos/testing` and `~telos/clients`. Use `recordingPort<T>()` to assert outgoing port calls without writing a custom fake adapter class first:

```ts
import { recordingPort, useTestApp } from "telos/testing";
import { expect, it } from "vitest";
import type { Notifier } from "~shop/ports/notifications/notifications.port.ts";
import { shop } from "~telos/clients";

const notifier = recordingPort<Notifier>();
const app = useTestApp({ ports: { Notifications: notifier.port } });
```

---

## Domain Agent Playbook

Use this loop when designing new features/modules upfront or refactoring an existing system's domain model:

1. **Read the whole architecture in one shot:**
   ```bash
   telos model            # concise Markdown overview (use --no-http for pure domain view)
   telos model --json     # structured JSON with types, schemas, errors, ports, unitOfWork spans
   ```
   Check `unitOfWork` spans before splitting modules—repositories committing inside one `unitOfWork` cannot simply be split into cross-module client calls without a saga/outbox redesign.
2. **Edit only the design slice:**
   - `telos.app.ts`, `*.module.ts` (`endpoints`, `ports`, `dependsOn`, `pureDomain`)
   - `domain/*.ts` (entities, value objects, state unions, pure rule functions, JSDoc)
   - `*.schema.ts`, `*.api.ts` (arg-0 contracts + `unimplemented()` for new use cases)
   - `*.port.ts` (port interfaces & event types)
   - `domain/*.test.ts` (pure unit tests) and `*.behavior.test.ts` (client-level acceptance specs)
3. **Validate the design in isolation from broken handlers/repositories/adapters:**
   ```bash
   telos check --design --web --json
   ```
   - `telos check --design` elides handler bodies (on anchored endpoints), port adapters, and persistence registrations, regenerates design `~telos/clients` & `~telos/browser`, typechecks all `*.behavior.test.ts` specs, and reports:
     - Implementation work queue (`unimplemented`, `drifted` across handler/repository closures, `uncheckable`, `contract_unknown`)
     - Contract boundary warnings (public contract types declared inside persistence files)
     - Catalog compatibility / durability warnings (removed or moved background jobs)
     - Web consumer impact (`--web`)
4. **Run pure domain tests (and any unaffected integration tests) against isolated `.telos/design`:**
   ```bash
   telos test --design shop/domain/
   ```
5. **Inspect the semantic diff and run the review lenses before handoff:**
   ```bash
   telos model --diff HEAD                              # semantic diff (Markdown or --json)
   telos model --diff HEAD --html --out .telos/model.html  # interactive graph + blast-radius overlay
   ```
   Catches both type changes and non-type changes (widened unions, changed pure rule bodies, tightened Zod refinements, edited JSDoc, shifted `unitOfWork` spans, new behavioral test cases). Finish with the **Socratic Review Gate** in chat before handing off to implementation.

---

## Implementation Agent Playbook

Use this loop to implement new designs or bring an existing codebase back to green after a domain refactor:

1. **Read the machine-verified work queue:**
   ```bash
   telos check --design --web --json
   telos model --diff main --json
   ```
2. **Work down the queue (parallelizable per module or feature):**
   - Replace `unimplemented()` stubs on endpoints and ports with real Drizzle schemas, migrations, repositories, readers, handlers, and adapters.
   - Use `currentIdempotency()` inside `db.unitOfWork(...)` for idempotent commands.
   - Review every non-type item from `telos model --diff` (e.g. SQL queries mirroring a changed pure domain rule, exhaustive handling of widened union variants, refined Zod constraints).
   - Address any catalog compatibility warnings (for moved background commands, either drain pending jobs first or retain the old address during rollout; for moved idempotent commands, pin `idempotency.operation` to the previous identifier).
   - Fix any `drifted` web consumers reported by `--web`.
3. **Verify full readiness and generate review artifacts before handoff or deploy:**
   ```bash
   telos check
   telos test --gaps
   telos test --storyboard
   telos catalog --check
   ```
   Run the **Socratic Review Gate** in chat for any non-trivial behavioral trade-offs encountered during implementation.

---

## Visibility & Review Lenses

Four zero-sync lenses project the live codebase into reviewable views for humans:

| Lens | Command | Question it answers |
| --- | --- | --- |
| **Interactive Graph** | `telos model --html [--diff <ref>] [--out <path>]` | *"Are my module boundaries, transactions, and event flows clean?"* |
| **Test-Driven Storyboards** | `telos test --storyboard [--out <path>]` | *"What actually happens end-to-end in Scenario X?"* |
| **Playable Sandbox** | `telos sandbox [--port <n>]` | *"Does this actually behave right when I poke at edge cases?"* |
| **Socratic Review Gate** | Agent chat only (never saved as a doc) | *"What 3–5 behavioral trade-offs did the agent run into?"* |

### 1. Interactive Graph (`telos model --html`)
Generates a zero-dependency, self-contained HTML graph and inspector directly from `buildModel()` (with optional `--diff <ref>` 1-hop blast-radius filtering):
- Bounded-context module swimlanes with `dependsOn` / observed dependencies
- Typed edges for cross-module `calls`, transactional `enqueues`, and `port` calls
- Implementation status dots (`ok`, `unimplemented`, `drifted`, `uncheckable`), `unitOfWork` transaction badges, and persistence-leaking `contractBoundaries` warnings
- Tabs for **Graph + Inspector**, **Domain Vocabulary**, and **Error Matrix**

### 2. Test-Driven Storyboards (`telos test --storyboard`)
Records real `Command → Transaction (COMMITTED / ROLLED BACK) → Outbox → Background Job → Port → Clock` causal traces from existing tests using `useTestApp()` / `useTestDatabase()` with zero test boilerplate and zero runtime overhead when disabled:
- Writes `.telos/test/storyboard.html` (or `--out <path>`) and `.telos/test/storyboard.json`
- Defaults to a clean **Domain View** (`CMD`, `QRY`, `JOB`, `TX`, `OUTBOX`, `PORT`, `CLOCK`) with toggles for `+ Repos` and full JSON payload inspection

### 3. Playable Sandbox (`telos sandbox`)
Boots a local in-memory sandbox (`http://localhost:4310` by default) over fresh PGlite databases, a frozen `TestClock`, and an explicit `JobStore`:
- Auto-generates schema-driven forms from each endpoint's `WireSchema` (with `Form`/`JSON` toggle, UUID generation, and 1-click entity-ID fill chips learned from prior responses/state)
- Includes `+1h` / `+1d` / `+7d` clock travel, `Drain Jobs`, `Reset World`, auto-refreshed **Live State** query snapshots, live **Session Trace** and **Port Events**, **Domain Rules** reference, and a 1-click **Vitest Spec** exporter that turns your interactive edge-case session into a runnable `*.behavior.test.ts`

### 4. Socratic Review Gate (chat only — do not save as a file)

Before handing off to implementation (or marking a non-trivial change ready to merge), run:
- `telos check --design` and `telos model --diff <base>` (or `telos model` on greenfield)
- `telos test --storyboard` (if runnable tests exist)

Then pause and present **3–5 behavioral trade-offs or forced assumptions** in chat.

**Rules:**
1. **No file lists or recap.** The interactive graph, `telos model --diff`, and storyboards already show *what* changed. Focus only on *why* and *what could reasonably be different*.
2. **Rank by cost to reverse later.** Put durable contract, idempotency, state-machine, and outbox/consistency choices first; put internal heuristics last.
3. **Audit these 6 fault lines** before choosing your 3–5 items:
   - **Atomicity & ordering:** What is inside `unitOfWork` vs outbox vs `afterCommit`? What if async events arrive out of order?
   - **Idempotency & replay:** What defines "same business action" vs `idempotencyConflict`? What should a retry return after a subsequent state transition?
   - **Error taxonomy & no-ops:** Which edge cases fail loudly (`409`/`422`) vs succeed idempotently vs fail input validation (`400`)?
   - **Boundaries & ownership:** Did any `contractBoundaries` warning, cross-module read, or shared type force a coupling choice?
   - **External failure & retries:** What happens when a port call fails or exhausts `maxAttempts`?
   - **Unverified edge cases:** What important scenario is *not* yet pinned down by a `*.behavior.test.ts`?
4. **Use this exact 4-line structure per item** so the reviewer can answer concisely (e.g. `1A, 2B, 3 keep`):
   - **Tension:** Concrete edge-case scenario (name the exact `module.operation` / domain rule).
   - **Current choice:** What is encoded right now (cite the contract, error kind, `unitOfWork`, or test case) + reversibility (`hard after prod` | `easy later`).
   - **Alternative:** The credible other behavior and what it trades away.
   - **Question:** One direct choice for the reviewer (mark your recommendation).
5. **Stop and wait.** Do not write this review to disk, and do not start implementation until the reviewer answers.

---

## Durability Notes

- **Background jobs (`jobFingerprint`)**: Job compatibility hashes only `{ address, request, refined }`. Upgrading `errors: [...]` to an HTTP status table, exposing a background command over HTTP, or tuning `maxAttempts` will **not** strand pending jobs. Moving an endpoint's address or changing its request wire shape **will** be flagged by `telos check --design` against `telos.catalog.json`.
- **HTTP response projection**: Exposed JSON responses are automatically projected against the declared `output` wire schema so structural TypeScript assignment cannot leak extra database columns.
