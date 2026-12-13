# Retries, failure and the run timeout

What happens when a workflow step fails. The terms *workflow*, *step document*, *workflow step*, *run* and *job* are defined in the [README](../README.md#concepts).

## Four things called "retry"

| Setting | Where it is set | What it repeats |
|---|---|---|
| `retryOnFailure`, `maxRetries`, `retryDelay` | On a step document (`automation-steps`, under **Advanced**) | That step, in every workflow that uses it. |
| `errorHandling: 'retry'`, `maxRetries`, `retryDelay` | On a workflow (under **Error Handling**) | Every step of that workflow that has no retry settings of its own. |
| `retries`, `retryDelay` | In the input of an `http-request-step` | The HTTP request, inside one attempt of the step. At most 5. |
| `retryWorkflowRun(payload, runId)` | Called from your code | A finished run: it starts a new run from the stored trigger data. See [Retrying a run](./runs.md#retrying-a-run). |

## Step retries

Which settings apply to a step:

| Step document | Workflow `errorHandling` | Retries |
|---|---|---|
| `retryOnFailure: true` | any | the step document's `maxRetries` and `retryDelay` |
| `retryOnFailure: false` (default) | `retry` | the workflow's `maxRetries` and `retryDelay` |
| `retryOnFailure: false` (default) | `stop` or `continue` | none |

- `maxRetries` is the number of retries after the first attempt, so `3` means up to 4 attempts. Empty means 3; `0` means no retries. A step document with `retryOnFailure: true` and `maxRetries: 0` is never retried, also in a workflow with `errorHandling: 'retry'`.
- `retryDelay` is the wait before each retry in milliseconds (empty means 1000). The delay is fixed; there is no backoff.
- Every attempt is a separate job in `payload-jobs` with the same resolved input; the step's condition and input expressions are evaluated once, before the first attempt. An input expression that fails there fails the step without an attempt, so it is not retried.
- The step result on the run records `attempts`, `retryCount` (`attempts - 1`) and `lastError`, the error of the most recent failed attempt, which is kept when a later attempt succeeds. Each failed attempt that is retried also adds a `warn` entry to the run's `logs`.
- The plugin does the retrying, not Payload: `retries` on a task's own config is ignored for a task run as a workflow step, and the job of a failed attempt is cancelled so a job runner does not run it again outside the run.

Where the delay is spent depends on the plugin option `execution.mode`:

- `inline` (default): the run waits inside the hook or call that fired the trigger, for every delay. Keep `maxRetries × retryDelay` short, or use queue mode.
- `queue`: a delay up to `execution.maxInProcessRetryDelay` (default 5000 ms) is waited inside the `automation-workflow-run` job. For a longer delay the run is saved with status `pending`, the waiting step gets `nextRetryAt`, and a new `automation-workflow-run` job is queued with Payload's `waitUntil`. The run continues from its stored step results when a job runner picks that job up, so no runner is blocked while waiting. The retry therefore happens at the first job-runner pass after `nextRetryAt`, and expressions of later steps see the stored (serialized) step outputs.

## When a step has failed

A step only counts as failed after its last attempt failed. The workflow's `errorHandling` then decides:

| `errorHandling` | The run |
|---|---|
| `stop` (default) | Ends as `failed` with the step's error. Steps that had not started stay `pending`. |
| `retry` | The same as `stop`. The difference is the default retry settings above. |
| `continue` | Carries on with the steps that do not depend on the failed one, and ends as `completed`. Steps that depend on the failed step, directly or through other skipped steps, are recorded as `skipped` with an `output.reason` such as `Dependency "fetch-user" failed`. |

Under `continue`, a dependent workflow step that has its own `condition` is not skipped automatically; its condition decides. A workflow step with a dependency on a step with the slug `fetch-user` and the condition `` steps.`fetch-user`.state = 'failed' `` runs only when `fetch-user` fails, which makes it an error handler.

The same rule applies to a condition that says nothing about the dependency: a workflow step that depends on `fetch-user` and has the condition `trigger.doc.total > 100` runs for a large order after `fetch-user` failed, and reads nothing from `` steps.`fetch-user`.output ``. To keep such a step from running without its dependency, add the dependency's state to the condition: `` trigger.doc.total > 100 and steps.`fetch-user`.state = 'succeeded' ``.

A dependency on a slug that does not exist, or a cycle of dependencies, fails the run under every setting.

## Timeout

A workflow's `timeout` (milliseconds, default `300000`; `0` or empty for no limit) limits the whole run, counted from the moment its steps start, including retries, retry delays and the time a queued run is paused for a retry. There is no per-step timeout.

When the time is up, the run ends as `failed` with the error `Workflow timed out after <n> ms`, whatever `errorHandling` is. Steps that were running are recorded as `failed` with a `Step timed out: ...` error, steps that had not started stay `pending`, and no further step or retry starts.

A running task handler cannot be interrupted: Payload gives task handlers no cancellation signal, so an HTTP request or database write already under way still finishes. The plugin cancels the step's job, so Payload discards its result and never runs it again, and whatever the handler returns later is not written to the run. Give long-running custom tasks their own limit (the `http-request-step` has a `timeout` input).

## When the failure itself cannot be stored

A run always ends as `failed` when it fails, even if the write that records the failure is rejected (a hook on `workflow-runs` throws, or a step result no longer fits the schema). The plugin then stores only `status`, `completedAt` and `error`, and `error` says that the step results, context and logs are missing and why.
