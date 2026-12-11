# CLAUDE.md

Guidance for AI agents working in this repository. User-facing behavior is documented in `README.md`; keep it in sync when you change behavior.

## Commands

- `pnpm install --frozen-lockfile` - install (pnpm only)
- `pnpm lint` - ESLint; must report 0 errors
- `npx tsc --noEmit` - typecheck
- `pnpm test:types` - type tests (`type-tests/`, `tsconfig.type-test.json`)
- `pnpm test:int` - vitest: unit tests (`src/**/*.test.ts`, `tests/*.test.ts`, `test/*.spec.ts`) and integration tests against a real Payload + SQLite (`tests/int/*.int.spec.ts`)
- `DATABASE_ADAPTER=postgres DATABASE_URI=postgres://user:pass@host:5432/postgres pnpm test:int` - the same tests on Postgres (one database per Payload instance, created and dropped by the run; the user must be allowed to create databases, and the server needs `max_connections=500`); `DATABASE_ADAPTER=mongodb DATABASE_URI=mongodb://host:27017/?replicaSet=rs0` for a MongoDB replica set (the URL must name the replica set; without `DATABASE_URI` an in-memory replica set is started). The scheme and the setup come from `@xtr-dev/payload-tx/testing` (`tests/globalSetup.ts`, `tests/int/build-test-config.ts`); `buildTestConfig({ transactions: true })` turns transactions on for SQLite too
- `pnpm build` - copyfiles, `tsc` declarations, SWC to `dist/`
- `pnpm dev` - dev app in `dev/` (Next.js, SQLite); `pnpm dev:generate-types` regenerates `dev/payload-types.ts`

CI (`.github/workflows/ci.yml`) runs lint, typecheck, type tests, integration tests (SQLite) and the build on every PR, plus the integration tests on a Postgres 16 service container without extensions and on a MongoDB 7 replica set. Playwright e2e (`pnpm test:e2e`) is not run in CI.

## Architecture

- `src/plugin/index.ts` - `workflowsPlugin`: adds the collections, the webhook endpoint, collection/global hooks, step tasks, the queued-run and scheduled-trigger tasks, `payload-jobs` fields, and seeds workflows in `onInit`. Options are typed in `config-types.ts`.
- `src/collections/` - `automation-triggers`, `automation-steps`, `workflows`, `workflow-runs`. Access defaults to admin users (`access.ts`); read-only (seeded) workflows lock themselves and the triggers/steps they reference (`src/utils/readonly-access.ts`).
- `src/plugin/trigger-hook.ts` - hook handler that finds matching triggers (cached, `trigger-cache.ts`) and runs their workflows. The expression context gets `trigger.req` as `{ user, locale, fallbackLocale }` only, never the live `PayloadRequest`.
- Transactions: the helpers come from `@xtr-dev/payload-tx` (a regular dependency). A hook inside a database transaction defers its inline workflows until the commit with `deferUntilCommitted`, and a rollback drops them. The functions called from code with a transactional `req` (`triggerWorkflowById`, `triggerCustomWorkflow`, `retryWorkflowRun`, `runScheduledTriggers`) do the same and return a result with `deferred: true` and a `completion` promise. Every call site handles the three outcomes separately: `'deferred'`, `'no-transaction'` (run now) and `'transaction-ended'` (start nothing: the hook logs a warning, the functions throw or return a failed result, see `src/core/transaction-ended.ts`). `withoutTransaction(req)` is the view of a request every run and every step works with: its own `transactionID` and data loader, so parallel steps (and runs started from one request) never write in each other's transactions. Claims (a queued run, a scheduled trigger's occurrence, cancelling a run) use `claimUpdate`. The one place that opens a transaction itself is `WorkflowExecutor.writeUnlessCancelled`, with Payload's `initTransaction`: every write the executor makes to a run goes through it, so that a status stored by `cancelWorkflowRun` (`src/core/cancel-workflow-run.ts`) is never written over. `warnIfNoTransactions` runs once in the plugin's `onInit`.
- `src/core/shared-state.ts` - state shared between copies of the plugin in one process (logger, trigger cache, step output slots, run-as by request).
- `src/plugin/webhook-endpoint.ts` - `POST /api/automation/webhooks/:path`, secret checked against a stored SHA-256 hash.
- `src/core/workflow-executor.ts` - resolves steps (base `config` + `inputOverrides`), orders them into dependency batches by slug, runs each step as a Payload job, records the run. Step context is keyed by slug with the display name as an alias.
- `src/core/expression-engine.ts` - JSONata with custom functions, a compiled-expression cache and a 5 s timeout. `transform()` evaluates a string only when the whole string is `{{ ... }}`.
- `src/core/step-output-capture.ts` - wraps task handlers so outputs survive `deleteJobOnComplete`.
- `src/core/field-policy.ts` - the `fieldPolicy` option and its alias `redactFields`: one allowlist or denylist per collection/global, compiled against the Payload config into a plan per collection, and applied (on copies) to trigger documents, document step outputs and every document populated inside them through relationship, upload, join and rich text fields. Two scopes: `stored` (every rule) and `live` (allowlists, plus denylists with `hideFromExpressions`). All callers get plans from `getPolicyPlans`; a per-run policy would plug in at `WorkflowExecutor.policyPlans`.
- `src/core/run-as.ts` - the per-workflow `runAs` setting (`author`, `trigger-user`, `system`; a missing value is `system`). `resolveRunAs` loads the user when a run starts; `applyUserAccessToTrigger` reduces the trigger's documents to what that user may read (a per-run policy compiled with `compilePolicyPlans`, plus a lookup for collections with a query constraint); `bindStepRunAs` / `getRunAs` hand the user to a step's task handler through the output slot of `step-output-capture.ts`. The save rules (default on create, `runAs.allowSystem`, the author, and the guard on triggers and steps a workflow uses) are field hooks in `src/collections/run-as-fields.ts`, because only field hooks receive `overrideAccess`. Never pass the triggering `req` to the Local API with another `user`: the Local API writes the user onto the request (`isolateRequest`).
- `src/core/loop-guard.ts` - the `loopGuard` option. Every step runs with a request whose `context` names its run (`WORKFLOW_CHAIN_CONTEXT_KEY`: workflow and depth); the trigger hook and the from-code functions read it in `decideWorkflowStart` to refuse a workflow started by its own step, or deeper than `maxDepth`. Queued runs carry the depth in their job's input.
- `src/core/policy-warnings.ts` - warns once per workflow and path when an expression reads a field the policy removes; works on the expression's AST and the compiled plans, not on data.
- `src/core/scheduled-triggers.ts`, `workflow-run-task.ts`, `retry-workflow-run.ts`, `cancel-workflow-run.ts`, `trigger-custom-workflow.ts` - cron triggers, queued execution, retries, cancelling, `triggerWorkflowById` / `triggerCustomWorkflow`.
- `src/steps/` - built-in step tasks (`*.ts`) and handlers (`*-handler.ts`). The HTTP step makes its requests with `http-client.ts` (`node:http`, redirects followed by hand) so that every connection is checked against the `httpStep.allowInternalAddresses` policy of `src/utils/internal-address.ts` at the moment the name is resolved; do not replace it with `fetch`.
- `src/core/credential-redaction.ts` - replaces credentials in the stored copy of a step input by `[redacted]`. `WorkflowExecutor.executeStep` builds three copies of an input: the handler's (handed over through the output slot), the stored one (run, context) and the job's.
- Exports: `.` is types only; `./server` has the plugin, step tasks and server functions; `./client` has admin components (referenced by import-map path `@xtr-dev/payload-automation/client#...`). `./rsc`, `./fields`, `./views` are placeholders.

## Conventions

- PR titles use conventional commits (`feat:`, `fix:`, `docs:`, `deps:` ...); a `!` marks a breaking change. PRs are squash-merged.
- Never bump `package.json` versions or edit `CHANGELOG.md` in PRs.
- Releases are manual: Actions, then the "Release" workflow, which uses the shared `xtr-dev/.github` workflow and `@xtr-dev/changelog` to derive the version and changelog from conventional commits.
- Collection or field changes need a note about migrations for SQL adapters in `UPGRADING.md`, under the version that introduces them (unreleased changes go under the "Unreleased" heading at the top). What an upgrading host has to do or will notice goes there too.
