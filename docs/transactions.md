# Workflows and database transactions

When a workflow starts relative to the database transaction of the operation that triggered it, what the plugin does on a database without transactions, and what a call from your own code returns when it is made inside a transaction.

The terms *workflow*, *trigger*, *run* and *job* are defined under [Concepts](./concepts.md). `execution.mode` is the plugin option that chooses between running steps in the triggering call (`'inline'`, the default) and in your job runner (`'queue'`).

Transaction handling comes from [`@xtr-dev/payload-tx`](https://github.com/xtr-dev/payload-tx), which is installed with the plugin.

## Which databases have transactions

Payload runs collection and global hooks inside the database transaction of the operation that fired them, when the database uses transactions:

| Database | Transactions |
|---|---|
| Postgres | Yes, unless the adapter is given `transactionOptions: false`. |
| MongoDB | Only when the server is a replica set and the connection URL names it (`?replicaSet=rs0`). |
| SQLite | Only when the adapter is given `transactionOptions`. |

On Postgres before Payload 3.95.0, a `COMMIT` that fails can go unnoticed: the operation reports success although its writes were rolled back, and the waiting workflows run. The [table in the payload-tx README](https://github.com/xtr-dev/payload-tx#what-you-get-per-database) has the details per database and adapter setting.

Hooks of read operations run without a transaction on every database.

## Hooks and database transactions

A workflow triggered from a hook inside a transaction starts when that transaction has committed:

- Its steps see the committed document, and a `workflow-runs` document exists only for operations that were committed.
- If the operation fails and is rolled back, no workflow starts and no run is stored.
- With `execution.mode: 'inline'` the operation still waits for the workflow: `payload.create()` or the REST request returns after the last step, as it does without transactions.
- When several operations share one transaction (you pass the same `req` to nested Local API calls), their workflows all start when the outermost operation commits, in the order they were triggered.
- This also holds for the `before*` hooks: with a transaction, a workflow triggered by `beforeChange` runs after the change is stored. The trigger's `condition` is still evaluated in the hook, on the hook's arguments.

Without a transaction the workflow runs inside the hook. A workflow on a `before*` hook then runs before the change is written, and a workflow on an `after*` hook cannot be undone by a later failure of the operation.

With `execution.mode: 'queue'` nothing is deferred: the `pending` run and its job are written inside the transaction, so they are stored or rolled back together with the operation, and the steps run later in your job runner.

### How the plugin learns that a transaction ended

The plugin learns about the commit or rollback from the database adapter's `commitTransaction` and `rollbackTransaction`, which Payload calls for every transaction. If your own code ends a transaction another way (through a reference to those methods taken before the plugin loaded, or on the database client directly), the plugin notices within a few seconds that the transaction is gone and runs the waiting workflows, with a warning in the log.

It cannot tell whether such a transaction was committed, so in this one case **a workflow can run for a change that was rolled back**.

A workflow that is waiting for a commit is dropped when Postgres or SQLite cannot commit the transaction because a statement in it failed.

## A request whose transaction has already ended

A request can still carry the id of a transaction that the database has already ended. This happens when:

- another operation that shared the transaction failed and rolled it back, or the database aborted it; the change the hook reports is then not stored;
- an operation is given a copy of a request kept from an earlier operation.

No workflow is started for such a request, because there is no commit left to wait for and the changes made with the request may not be stored.

| Where | What happens |
|---|---|
| A collection or global hook | Nothing starts. A warning is logged: `Workflow not started: the database transaction of the request that fired the trigger has already ended, so the change it made may have been rolled back`. |
| `triggerWorkflowById`, `retryWorkflowRun` | Throw an error that ends in `…carries a database transaction that has already ended, so it cannot wait for that transaction's commit. Call it while the transaction is open, or with a request that is not part of a transaction.` |
| `triggerCustomWorkflow`, `runScheduledTriggers` | Return, for each workflow, a result with `status: 'failed'` and that message in `error`. `triggerCustomWorkflow` sets `runId` to the string `'failed'`. |

To avoid it, pass the live request of the current operation, or a request without a `transactionID`.

## Databases without transactions

A run writes several documents: the run, a job per step, and whatever its steps change. On a database without transactions a failure halfway leaves the earlier writes in place, and Payload's adapters run without transactions silently. The plugin therefore checks the database when Payload starts and logs one warning when it has no transactions:

```text
Writes spanning several documents are not atomic on this database (SQLite). Reported for: @xtr-dev/payload-automation. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.
```

The check opens a transaction and rolls it back at once, so it writes nothing. If you run without transactions on purpose, set the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` to `true` or `1`. The warning is logged once per Payload instance, also when other plugins that use `@xtr-dev/payload-tx` are installed; it then names all of them.

## Parallel steps

Workflow steps that run in parallel do not share a database transaction. Every step reads and writes in transactions of its own, so a step that fails does not undo what another step running in parallel wrote.

## Calls from code inside a transaction

`triggerWorkflowById`, `triggerCustomWorkflow`, `retryWorkflowRun` and `runScheduledTriggers` accept a `req`. When that `req` is part of an open database transaction, for example the `req` of a collection hook on Postgres, the steps cannot run before the call returns: every step is a Payload job, and Payload's job runner cannot use a job that an open transaction has written. The workflow then starts when the transaction has committed, and the call resolves right away to a deferred result, `{ deferred: true, ..., completion }`.

**Do not await `completion` before the transaction has ended.** It settles only after the commit or the rollback. Inside a hook, the operation that owns the transaction commits after your hook returns, so a hook that awaits `completion` never finishes.

In a hook, start the workflow and return without awaiting `completion`. The operation that fired the hook commits, and its commit waits for the run, so `payload.create()` or the REST request still returns after the last step:

```typescript
import type { CollectionAfterChangeHook } from 'payload'

import { triggerWorkflowById } from '@xtr-dev/payload-automation/server'

// `workflowId` is the id of a workflow with a manual trigger.
export const startImportWorkflow: CollectionAfterChangeHook = async ({ doc, req }) => {
  // Pass the hook's `req`, so that the workflow waits for this operation's commit.
  await triggerWorkflowById(req.payload, workflowId, 'manual', { postId: doc.id }, req)
  // Not awaited: `completion` settles after the commit, which happens after this hook returns.
  return doc
}
```

When your own code opens the transaction, it owns the commit. Await `completion` only after the commit:

```typescript
import { commitTransaction, createLocalReq, initTransaction, killTransaction } from 'payload'

import { triggerWorkflowById } from '@xtr-dev/payload-automation/server'

// `payload` is your Payload instance and `workflowId` the id of a workflow with a manual trigger.
const req = await createLocalReq({}, payload)
await initTransaction(req)
let result: Awaited<ReturnType<typeof triggerWorkflowById>>
try {
  const post = await payload.create({ collection: 'posts', data: {}, req })
  result = await triggerWorkflowById(payload, workflowId, 'manual', { postId: post.id }, req)
  // { deferred: true, status: 'triggered', runId: '', workflowId, workflowName, completion }
  await commitTransaction(req)
} catch (error) {
  await killTransaction(req)
  throw error
}

if (result.deferred) {
  const outcome = await result.completion
  // null: the transaction was rolled back, no run was started or stored.
  // Otherwise the usual result, with the real runId and status 'triggered' or 'failed'.
}
```

The deferred result differs per function:

| Function | Deferred result | `completion` resolves to |
|---|---|---|
| `triggerWorkflowById` | `{ deferred: true, status: 'triggered', runId: '', workflowId, workflowName, completion }` | A `TriggerResult` with the real `runId`, or `null` after a rollback. |
| `triggerCustomWorkflow` | An array of the same shape, one per workflow. | As above. |
| `runScheduledTriggers` | `{ deferred: true, status: 'triggered', triggerId, workflowId, completion }` per workflow, without a `runId`. | A `ScheduledTriggerResult`, or `null` after a rollback. The trigger's claim is rolled back too, so the occurrence fires on a later tick. |
| `retryWorkflowRun` | `{ deferred: true, status: 'deferred', id: '', completion }`: a placeholder instead of a run. `'deferred'` is not a status a stored run can have. | The new `workflow-runs` document, or `null` after a rollback. |

Rules that hold for all four:

- On a deferred result `status: 'triggered'` only says the workflow was accepted, and `runId` (or `id`) is an empty string because no run exists yet. Use `completion` for the outcome.
- Whether the workflow is a draft is checked, and a trigger's `condition` evaluated, when the call is made, not after the commit. A workflow that is kept from starting gets a result with `status: 'skipped'`, which is not deferred and has no `completion`.
- The commit itself waits for the run (`payload.db.commitTransaction`, or the operation that owns the transaction), so the operation still returns after the last step.
- `completion` rejects only where the direct call would have thrown after its checks: when the run could not be created. You can ignore the promise; a rejection is logged and never becomes an unhandled rejection.
- The checks that throw (unknown workflow, no trigger of that type, disabled workflow, a run that is still in progress) still throw from the call itself.
- With `execution.mode: 'queue'` nothing is deferred: the `pending` run and its job are written inside your transaction, and the result is the same as outside a transaction. `retryWorkflowRun` is the exception: it always runs inline, so it defers in queue mode too.
- Without a `req`, or with a `req` that has no transaction, the steps run before the call returns and the result has no `deferred` or `completion`.

`WorkflowExecutor.execute`, the low-level method the functions above call, does not defer: call it with a request outside a transaction.
