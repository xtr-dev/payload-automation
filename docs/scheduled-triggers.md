# Scheduled triggers

How to make scheduled (cron) triggers fire, and exactly when they do. The terms *workflow*, *trigger document*, *run* and *job* are defined in the [README](../README.md#concepts).

A trigger document of type **Scheduled (Cron)** runs its workflows on a cron expression (the `schedule` field, for example `0 9 * * *`; a leading seconds field is optional) in the trigger's `timezone` (an IANA name such as `Europe/Amsterdam`; empty means the server's timezone). Invalid expressions and timezones are rejected on save.

## What has to run

The plugin fires scheduled triggers from a Payload job task, `automation-scheduled-triggers`. Payload's scheduler queues that task every *tick*: the plugin option `scheduledTriggers.tick`, a cron expression, by default `* * * * *` (every minute).

**Nothing fires unless your app runs Payload's job queue with scheduling.** There are three ways.

### A long-running server

```typescript
import { buildConfig } from 'payload'

export default buildConfig({
  // ... the rest of your config, including workflowsPlugin
  jobs: {
    // The queue must match scheduledTriggers.queue ('default' unless set).
    autoRun: [{ cron: '* * * * *', queue: 'default' }],
    // Required whenever you set `jobs` yourself: without a `tasks` array the
    // plugin's step types are not registered (see "Limits" in the README).
    tasks: [],
  },
})
```

In a Next.js app, `jobs.autoRun` alone is not enough: Payload only starts the `autoRun` crons when it is loaded with `cron: true`. The admin panel loads it that way, a plain `getPayload({ config })` in your own server code does not, so after a restart nothing fires until someone opens `/admin`. Load Payload with `cron: true` when the server starts, from `instrumentation.ts` (in `src/` if your app uses it):

```typescript
// instrumentation.ts
export async function register() {
  // Payload needs Node.js; skip the Edge runtime, where register() also runs.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return

  const { getPayload } = await import('payload')
  const { default: config } = await import('@payload-config')

  // Starts the autoRun crons once per server process; later getPayload calls reuse the instance.
  await getPayload({ config, cron: true })
}
```

Next.js bundles `instrumentation.ts` separately from your routes, so the plugin's code is loaded twice in the server process. Workflows started from a route or server action (`triggerWorkflowById`, `triggerCustomWorkflow`) still work on the Payload instance that `register()` created, step outputs included: the plugin keeps its state in one place shared by both copies.

### Serverless

Call `GET /api/payload-jobs/run?queue=default` from an external cron (for example Vercel Cron) at least as often as the tick. The endpoint requires a logged-in user by default, so set `jobs.access.run` to accept your cron's credentials (for example, compare the `Authorization` header with a `CRON_SECRET` environment variable).

### Your own runner

Call `await payload.jobs.handleSchedules()` and then `await payload.jobs.run()`. Or skip Payload's scheduler: set the plugin option `scheduledTriggers: false` and call `runScheduledTriggers(payload)` from `@xtr-dev/payload-automation/server` on your own timer. It returns one result per workflow it reached: `{ status: 'triggered' | 'skipped' | 'failed', triggerId, workflowId, runId?, error?, discarded? }`.

## How firing works

- On each tick, every trigger whose next occurrence after its `lastFiredAt` has passed fires once.
- Each occurrence is claimed with an atomic update first, so overlapping ticks and multiple server instances do not fire it twice. The claim only succeeds while `lastFiredAt` still has the value the tick read, so a trigger that was saved with a new schedule in the meantime waits for the next tick.
- Firing is at most once: a crash between the claim and the run skips that occurrence.
- Occurrences missed during downtime fire once in total, not once each.
- A new or changed schedule starts counting from the save time, so past occurrences are never backfilled.
- Occurrences that pass while a workflow is disabled, or whose trigger condition is false, are consumed, not fired later.
- Every fired occurrence stores a run. A trigger's condition is evaluated before any step runs and only sees the schedule's own data, so it cannot skip a tick that turns out to have nothing to do. Use the workflow's [`discardRunWhen`](./runs.md#keeping-idle-runs-out-of-the-history) to keep those runs out of the history.
- Precision is the tick: with the default, up to about a minute late.

## What expressions see

| Path | Value |
|---|---|
| `trigger.type` | `'scheduled'` |
| `trigger.scheduledAt` | The occurrence being fired, as an ISO string. |
| `trigger.firedAt` | When the tick ran. |
| `trigger.previousFiredAt` | The trigger's `lastFiredAt` before this occurrence. |
| `trigger.schedule`, `trigger.timezone` | The trigger's cron expression and timezone (`null` when empty). |
| `trigger.firedTrigger` | The `automation-triggers` document. |

A workflow with a scheduled trigger cannot run as `trigger-user`, because no user fires it (see [Run As](./run-as.md#the-trigger-user)).
