# Runs: reading, discarding and retrying

A *run* is one execution of a workflow, stored as a document in the `workflow-runs` collection. The other terms used here (*workflow*, *step document*, *workflow step*, *job*) are defined under [Concepts](./concepts.md).

## Runs and statuses

Every execution is a document in `workflow-runs` (admin panel: **Automation > Workflow Runs**) with `triggerData`, `stepResults`, `context` (the trigger data and step outputs that expressions read), `logs`, `error` and a status. The plugin never deletes runs, except those for which a workflow's [`discardRunWhen`](./concepts.md) expression is true.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-automation/main/.github/assets/screenshots/workflow-runs-list.png" width="820" alt="The Workflow Runs list in the admin panel: nine runs with their workflow, a Completed or Failed status, the trigger that fired, start time and duration."></p>

| Status | Of a run | Of a step (an entry of `stepResults`) |
|---|---|---|
| `pending` | Queue mode: stored, waiting for your job runner, or paused until a step's retry is due | Not started, or waiting for a retry |
| `running` | Steps are executing | Executing |
| `completed` | Every step succeeded or was skipped, or steps failed under `errorHandling: 'continue'` | |
| `succeeded` | | The task returned an output |
| `failed` | A step failed under `stop` or `retry`, the run timed out, or it could not start (for example its run-as user no longer exists). `error` has the reason | The last attempt failed; `error` has the message |
| `cancelled` | Your code called [`cancelWorkflowRun`](./runs.md#cancelling-a-run) before the run had finished | |
| `skipped` | | Its condition was false, a step it depends on failed under `errorHandling: 'continue'` and the step has no condition of its own, or the run was cancelled before the step started |

The stored field is called `status` in both places. Expressions read a step's status as `steps.<slug>.state`, and a task handler returns it as `state`: the same values under another name.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-automation/main/.github/assets/screenshots/workflow-run-step-result.png" width="820" alt="One step result of a stored run: status Succeeded, start and completion time, duration, the input the step received and the document it returned as output."></p>

Reading a step result, discarding runs with `discardRunWhen`, `cancelWorkflowRun` (stop a run that has not finished) and `retryWorkflowRun` (start a new run from a stored one): [runs.md](./runs.md).

## Fields of a run

| Field | Content |
|---|---|
| `workflow` | The workflow that ran. |
| `firedTrigger` | The trigger document that started it (empty when that document has been deleted). |
| `status` | `pending`, `running`, `completed`, `failed` or `cancelled` (see [Runs and statuses](#runs-and-statuses)). |
| `startedAt`, `completedAt`, `duration` | Timing; `duration` is in milliseconds. On a cancelled run `completedAt` is the moment it was cancelled. |
| `triggerData`, `inputs` | What the trigger handed the workflow: the hook arguments, the webhook body, the data passed from code. Both fields hold the same value. |
| `stepResults` | One entry per workflow step: `step` (the step document), `slug`, `stepName`, `stepIndex`, `status`, `startedAt`, `completedAt`, `duration`, `input` (after expressions were evaluated, with `[redacted]` in place of [credentials](./http-request-step.md#credentials-in-stored-runs)), `output`, `error`, `attempts`, `retryCount`, `lastError`, `nextRetryAt`. |
| `context` | The values expressions saw: `trigger`, and per step `steps.<slug>` with `state`, `input`, `output`, `error`. A step whose step name differs from its slug is stored a second time under that name, as expressions can read it. |
| `outputs` | The output of every succeeded step, keyed by step name. |
| `triggeredBy` | The email of the user whose request started the run, or `system` when there was none. With the plugin option `stripUserData`: `<collection>:<id>`. |
| `runAs`, `runAsUser` | Whose access the steps acted with (see [Run As](./run-as.md#on-a-run)). |
| `error` | The error that ended a failed run. |
| `logs` | Entries with `timestamp`, `level` and `message`: start, retries, field policy warnings, the end. |

What these fields can contain, and how to limit it, is covered under [Security](./security.md) and in [field-policy.md](./field-policy.md).

Runs are never deleted by the plugin, apart from `discardRunWhen` below. Clean old runs up yourself if the collection grows.

## Finding a run and a step result

`payload` is your Payload instance and `workflowId` the id of a workflow:

```typescript
import { findStepResult } from '@xtr-dev/payload-automation/server'

const { docs: runs } = await payload.find({
  collection: 'workflow-runs',
  where: { workflow: { equals: workflowId }, status: { equals: 'failed' } },
  sort: '-createdAt',
})

// The result of the workflow step with the slug 'send-email' in the newest failed run.
const emailStep = findStepResult(runs[0]?.stepResults, 'send-email')
console.log(emailStep?.status, emailStep?.error)
```

`findStepResult(stepResults, slug, stepName?)` returns the entry with that slug, or `undefined`. An entry without a stored slug is matched on its step name: `stepName` when given, otherwise `slug`.

## Keeping idle runs out of the history

A workflow that polls for work, such as a scheduled workflow whose step usually finds nothing, stores a run on every tick. To keep only the runs that did something, give the workflow a `discardRunWhen` expression: in the **Run History** section of the workflow in the admin panel, or as `discardRunWhen` in a `seedWorkflows` entry.

The example below is a `seedWorkflows` entry. It assumes a custom step type `release-unpaid-orders` that you wrote, whose handler returns `output: { released: <number of orders> }`:

```typescript
import type { SeedWorkflow } from '@xtr-dev/payload-automation'

const releaseUnpaidOrders: SeedWorkflow = {
  slug: 'release-unpaid-orders',
  name: 'Release unpaid orders',
  triggers: [{ type: 'scheduled', parameters: { schedule: '* * * * *' } }],
  steps: [{ name: 'Release', slug: 'release', type: 'release-unpaid-orders' }],
  discardRunWhen: 'steps.release.output.released = 0',
}
```

`discardRunWhen` is a bare JSONata expression (no `{{ }}`) that sees the same values as a step condition, evaluated once all steps have finished. When it is true, the run is deleted from `workflow-runs` instead of being stored as `completed`. With the built-in read step, `$count(steps.find.output.docs) = 0` does the same for a workflow step with the slug `find`; `steps.notify.state = "skipped"` discards runs in which a conditional workflow step with the slug `notify` did not run.

- The default is empty: every run is kept.
- A run that failed, and a run that completed with a failed step (`errorHandling: 'continue'`), is always kept.
- An expression that fails to evaluate counts as false, so the run is kept.
- The run exists while it is in progress, so it can show up in the history until it finishes. The step jobs of a discarded run that are still in `payload-jobs` (all of them with `jobs.deleteJobOnComplete: false`, otherwise only the jobs of failed attempts) are deleted with it.
- `triggerWorkflowById`, `triggerCustomWorkflow` and `runScheduledTriggers` report a discarded run with `discarded: true`; its `runId` no longer refers to a stored run. In queue mode the run is discarded later, by the job that runs its steps, so the result of the call does not have the flag.
- `retryWorkflowRun` always keeps the run it returns.

## Cancelling a run

`cancelWorkflowRun` stops a run that has not finished. It sets the run's status to `cancelled` and returns as soon as that is stored; it does not wait for steps that are executing.

```typescript
import { cancelWorkflowRun } from '@xtr-dev/payload-automation/server'

const result = await cancelWorkflowRun(payload, runId)

if (result.status === 'cancelled') {
  console.log(`Run ${result.runId} was ${result.previousStatus} and is now cancelled`)
}
```

What happens to the run depends on the status it had:

| The run was | After the call |
|---|---|
| `pending`, waiting in the queue | It never starts. The job that would have run it finds the run cancelled and does nothing. |
| `pending`, paused until a step's retry is due | The retry does not happen. |
| `running` | The steps that are executing finish, and their results are stored on the run. A failed attempt is not retried and no later step starts. The steps that never started are stored as `skipped`, with `output.reason` set to `Workflow run cancelled`. |

A step cannot be interrupted, because Payload gives a task handler no cancellation signal. A step that was executing when you cancelled therefore still has its effect: the email is sent, the document is written. Whatever that step returns, and whether it succeeds or fails, the run stays `cancelled`.

The call does not throw because of the state the run is in. `status` on the result tells what it found:

| `status` | Meaning |
|---|---|
| `cancelled` | The run was `pending` or `running` (see `previousStatus`) and is now cancelled. |
| `already-cancelled` | The run was cancelled earlier. Nothing changed. |
| `finished` | The run had already completed or failed. Nothing changed. |
| `not-found` | There is no run with that id. |

Other things to know:

- The function applies no access control. Check in your own endpoint or script that the caller may change the run before you call it.
- `completedAt` is set to the moment of the cancel. Who cancelled is not stored in a field. For a run cancelled while it was `pending`, the run's `logs` get an entry that names the user of `options.req`, when you pass one.
- `discardRunWhen` does not delete a cancelled run.
- With `options.req` inside an open database transaction the status is written in that transaction. A rollback leaves the run as it was. Unlike the functions that start a run, the call returns its normal result and nothing is deferred.
- With several server processes, a run executing in another process notices the cancel when it next writes to the run, which is after the batch of steps it is executing. On a database without transactions (SQLite without `transactionOptions`, a MongoDB server that is not a replica set) a cancel issued by another process in the very moment of that write can be overwritten. A cancel issued in the process that executes the run is always kept.
- There is no cancel button in the admin panel; call the function from your own endpoint or script.

## Retrying a run

`retryWorkflowRun` runs the workflow again from a run's stored `triggerData` and returns the new `workflow-runs` document. The original run is not changed. `payload` is your Payload instance and `failedRunId` the id of a finished run:

```typescript
import { retryWorkflowRun } from '@xtr-dev/payload-automation/server'

// Run every step again
const rerun = await retryWorkflowRun(payload, failedRunId)

// Or reuse the stored output of the steps that already succeeded
const resumed = await retryWorkflowRun(payload, failedRunId, { resumeFromFailedStep: true })
```

- A step that fails again does not make the call throw; check `status` on the returned run.
- The call throws when the original run does not exist, is still `pending` or `running`, has no workflow, or its workflow no longer exists. A `cancelled` run can be retried like a failed one.
- The retry uses the workflow's current definition, does not evaluate the trigger's condition again, and runs even when the workflow is disabled. It throws when the workflow is a draft: what is stored for an unpublished workflow is not meant to run. Publish the workflow, then retry.
- It always runs inline, also with `execution: { mode: 'queue' }`, so the returned run is finished.
- With `resumeFromFailedStep`, a succeeded step is only reused when it is at the same position, references the same step document and has the same slug as in the original run. Entries without a stored slug skip the slug check.
- Expressions see `trigger` as it was stored on the original run.
- With `options.req` inside an open database transaction the retry starts when that transaction has committed, and the call resolves to a placeholder instead of a run (see [Calls from code inside a transaction](./transactions.md#calls-from-code-inside-a-transaction)).
- Under `runAs: 'trigger-user'` the retry acts as the user recorded on the original run (see [Queued and retried runs](./run-as.md#queued-and-retried-runs)).

There is no retry button in the admin panel; call the function from your own endpoint or script.
