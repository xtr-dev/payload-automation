# Triggers

The five ways a workflow starts: a collection or global hook, a webhook, a cron schedule, or a call from your code (the trigger type `manual`). The terms are defined in [Concepts](./concepts.md).

## Collection and global hooks

`collectionTriggers` and `globalTriggers` choose which hooks the plugin registers. A trigger document can only select a collection or global listed there, and it only fires for a hook that is registered.

| | With `{ users: true }` | Can be enabled by name: `{ users: { afterLogin: true } }` |
|---|---|---|
| Collections | `afterChange`, `afterDelete`, `afterRead` | `beforeValidate`, `beforeChange`, `beforeDelete`, `beforeRead`, `beforeOperation`, `afterOperation`, `afterError`, and on auth collections `beforeLogin`, `afterLogin`, `afterLogout`, `afterForgotPassword`, `afterRefresh`, `afterMe`, `refresh`, `me` |
| Globals | `afterChange`, `afterRead` | `beforeValidate`, `beforeChange`, `beforeRead`, `beforeOperation` |

- An unknown hook name logs a warning at startup and is ignored. Saving a global hook trigger with a hook that globals do not have is refused.
- **`afterRead` runs for every document of every read**, also reads by the admin panel and by `read-document` steps. While no trigger document listens, each call is a lookup in a cached list. Once one listens, every document read costs a query for its workflows, and with inline execution the read waits for the run. Prefer listing hooks by name over `true`.
- A workflow cannot change or abort the operation: the hook returns nothing, and a failing workflow is logged and stored as a `failed` run while the operation succeeds. With inline execution the operation does wait for the workflow, up to its `timeout` (default 5 minutes).
- **A workflow is not started by its own steps.** A step that writes to the collection its workflow listens to fires that hook again, and the plugin leaves the workflow out: you do not need a `condition` to keep an `afterChange` workflow from starting itself. Workflows that start each other are stopped after five levels. See [Workflows that start workflows](#workflows-that-start-workflows).
- The list of hook trigger documents is cached for `triggerCacheTTL` (60 s). Edits made through the same Payload instance apply at once.

## Webhooks

A trigger document of type **Webhook** has a path and a secret. The plugin serves `POST /api/automation/webhooks/<path>`; the secret goes in an `X-Webhook-Secret` header or an `Authorization: Bearer` header. For an example trigger with the path `order-paid`, whose secret is in the shell variable `SECRET`:

```bash
curl -X POST https://your-app.example/api/automation/webhooks/order-paid \
  -H "X-Webhook-Secret: $SECRET" -H "Content-Type: application/json" -d '{"orderId": "abc-123"}'
# 200 {"webhookPath":"order-paid","workflows":[{"status":"triggered","workflowId":"3","workflowName":"..."}]}
```

- Responses: `404` for a path no trigger has, `401` without a valid secret, `200` with one entry per enabled, published workflow (`triggered`, `skipped` when the trigger's condition is false, or `failed` with an `error`). With inline execution the response is sent after all steps have finished.
- Expressions see the JSON body as `trigger.body` (`trigger.doc` holds the same value) and the query string as `trigger.query`. Request headers are not available.
- Only a SHA-256 hash of the secret is stored. It is never shown again; enter a new one to rotate it.

  The admin panel masks the secret while you type it. Use a long random value (`openssl rand -hex 32`). In `seedWorkflows`, the secret is `parameters.webhookSecret` and the path `parameters.webhookPath`.

## Workflows that start workflows

A step that creates, updates, deletes or reads a document fires the hooks of that collection, and those hooks start workflows like any other operation. Two rules keep that from going on forever:

| Rule | What happens | Option |
|---|---|---|
| No self-trigger | An operation made by a step never starts the workflow that step belongs to. The other workflows listening to the same hook start as usual | `loopGuard.allowSelfTrigger: true` turns the rule off |
| Depth limit | A run that no step started is at depth 0, a run started by one of its steps at depth 1, and so on. A workflow that would run at a depth above the limit is not started | `loopGuard.maxDepth`, default `5`; `0` removes the limit |

So with the defaults, a workflow on `orders` whose step updates the order runs once per change that somebody else makes. Workflows A and B that write to each other's collections run six times in total (depths 0 to 5) and then stop.

A workflow that is left out gets no run in `workflow-runs`. The log says why:

```text
WARN: Workflow "Sync stock" not started: a step of workflow "Update order" would start it at depth 6, beyond loopGuard.maxDepth (5)
```

For a workflow kept from starting itself, the first time is a warning and later times are logged at debug level.

```typescript
workflowsPlugin({
  // A workflow may start itself, at most 10 times in a row.
  loopGuard: { allowSelfTrigger: true, maxDepth: 10 },
})
```

What the rules do not see:

- **A custom step that calls the Local API without `req`.** The plugin recognises a step's operation by the request the step was given. Pass it on (`req.payload.update({ ..., req })`, or spread `getRunAs(req).access`, which contains it), as the built-in steps do. An operation made without it counts as made by nobody: it starts every listening workflow at depth 0, its own workflow included.
- **An HTTP step that calls your own API or a webhook of this plugin.** That is a new request, and the run it starts is at depth 0.
- **Scheduled and webhook triggers** start at depth 0, like a change made by a user. The rules apply to what their steps do.

With `execution.mode: 'queue'` the depth is stored on the run's job, so the limit holds when the runs are executed later. A step that calls `triggerWorkflowById` or `triggerCustomWorkflow` with its `req` is held to the same rules: the result is `status: 'skipped'` with `reason: 'loop-self'` or `'loop-depth'`.

## Schedules

A trigger document of type **Scheduled (Cron)** has a cron expression and an optional timezone. **Nothing fires unless your app runs Payload's job queue with scheduling**: `jobs.autoRun` on a long-running server (in Next.js also `getPayload({ config, cron: true })` at startup), or an external cron that calls Payload's job endpoint. A trigger fires at most once per occurrence, occurrences missed during downtime fire once in total, and precision is one minute by default. Setup and firing rules: [scheduled-triggers.md](./scheduled-triggers.md).

## From code

A workflow with a trigger document of type **Manual** can be started from server code. `payload` is your Payload instance. `triggerWorkflowById` takes the workflow's id, which for a seeded workflow you look up by its `slug` (`import-report` is an example):

```typescript
import { triggerWorkflowById, triggerCustomWorkflow } from '@xtr-dev/payload-automation/server'

const { docs } = await payload.find({ collection: 'workflows', where: { slug: { equals: 'import-report' } }, limit: 1 })

// One workflow. The third argument names the type of the trigger document to fire.
// The fourth is available to expressions as trigger.data.
const result = await triggerWorkflowById(payload, String(docs[0].id), 'manual', { source: 'import' })
if (result.status === 'failed') console.error(result.error, result.runId)

// Every enabled, published workflow that has a manual trigger.
const results = await triggerCustomWorkflow(payload, { data: { source: 'import' } })
```

The third argument must be the `type` of one of the workflow's trigger documents, normally `'manual'`; with any other value the call throws. Despite its name, `triggerCustomWorkflow` cannot define trigger types of your own; the five types are fixed. It starts every enabled workflow with a manual trigger (at most 100).

Both functions evaluate the trigger document's `condition`, as a hook does, against `trigger.data` (the data you pass), `trigger.type` and `trigger.triggeredAt`; `triggerCustomWorkflow` adds `trigger.user`. A workflow whose condition is false is not started: no run is stored, and its result has `status: 'skipped'`. When a workflow has several trigger documents of that type, it starts if one of them has no condition or a true one.

| Result `status` | Situation | Meaning |
|---|---|---|
| `'triggered'` | `execution.mode: 'inline'` | The run has finished without failing: it is `completed` (also when a step failed under `errorHandling: 'continue'`) or was discarded |
| `'triggered'` | `execution.mode: 'queue'` | A `pending` run and its job are stored. No step has run |
| `'triggered'` | Inline, called with a `req` inside an open database transaction | The workflow was accepted and starts after the commit. The result has `deferred: true`, an empty `runId` and a `completion` promise |
| `'skipped'` | Any | Nothing was started or stored; `runId` is an empty string. `reason` says why: `'draft'` when the workflow is not published, `'condition'` when the trigger's `condition` was false for this call or could not be evaluated, `'loop-self'` or `'loop-depth'` when the call came from a step and the [loop guard](#workflows-that-start-workflows) refused it |
| `'failed'` | Any | A run was created and ended as `failed`; `error` and `runId` say which |

Arguments and errors are in the [function reference](./api.md).

## Transactions

On a database with transactions (Postgres, a MongoDB replica set, SQLite with `transactionOptions`) a workflow triggered inside a transaction starts after the commit and not at all after a rollback. Without transactions the workflow runs inside the hook, so it has already run when the operation fails afterwards, and a run that fails halfway leaves its earlier writes in place. The plugin logs one warning at startup when the database has no transactions (silence it with `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true`).

A request can carry a transaction that has already ended, for example a `req` kept from an earlier operation and passed to a later one. Nothing starts for such a request: a hook logs a warning, and the functions throw or return a failed result. Details: [transactions.md](./transactions.md).
