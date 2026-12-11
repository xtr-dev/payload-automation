# @xtr-dev/payload-automation

[![npm version](https://badge.fury.io/js/@xtr-dev%2Fpayload-automation.svg)](https://www.npmjs.com/package/@xtr-dev/payload-automation)

A workflow automation plugin for PayloadCMS 3.x. Workflows are configured in the admin panel and run when documents change, on a cron schedule, from a webhook, or from your own code.

> **v0.x** — minor versions may contain breaking changes until 1.0.

## Features

- Run workflows from collection and global hooks, cron schedules, authenticated webhooks, or code
- Built-in steps for HTTP requests, document CRUD and email; any Payload task can be a step
- JSONata expressions for step inputs and conditions, including output from earlier steps
- Step dependencies: independent steps run in parallel, dependent ones in order
- Inline or queued (Payload job queue) execution
- Step retries with a delay, per step or as a workflow default, and a run timeout
- Run history in `workflow-runs`, with retry from a stored run and an optional rule that leaves idle runs out
- Read-only template workflows seeded from code
- Per workflow, steps act with the access of its author, of the user who fired the trigger, or with full access

## Requirements

- PayloadCMS ^3.79.1
- Node.js ^18.20.2 || >=20.9.0
- React ^19.0.0 (for client components; declared as a peer dependency)
- Any Payload database adapter: MongoDB, Postgres or SQLite. Postgres needs no extension (versions up to 0.6.1 required PostGIS, see [Upgrading](#upgrading))

## Installation

```bash
pnpm add @xtr-dev/payload-automation
```

## Quick Start

```typescript
import { buildConfig } from 'payload'
import {
  workflowsPlugin,
  HttpRequestStepTask,
  CreateDocumentStepTask,
  ReadDocumentStepTask,
  UpdateDocumentStepTask,
  DeleteDocumentStepTask,
  SendEmailStepTask,
} from '@xtr-dev/payload-automation/server'

export default buildConfig({
  // ... your config
  plugins: [
    workflowsPlugin({
      collectionTriggers: {
        posts: true,                 // afterChange, afterDelete and afterRead
        users: { afterChange: true }, // only the hooks you list
      },
      // Step types available to workflows. The built-in tasks are not
      // registered automatically: pass the ones you want to use.
      steps: [
        HttpRequestStepTask,
        CreateDocumentStepTask,
        ReadDocumentStepTask,
        UpdateDocumentStepTask,
        DeleteDocumentStepTask,
        SendEmailStepTask,
      ],
    }),
  ],
})
```

Then, in the admin panel, create a trigger in **Automation Triggers**, a step in **Automation Steps**, and a **Workflow** that references both. SQL adapters (Postgres, SQLite) need a migration for the new collections (`payload migrate:create`).

## Imports

```typescript
// Plugin, step tasks and server functions
import { workflowsPlugin, triggerWorkflowById, retryWorkflowRun } from '@xtr-dev/payload-automation/server'

// Admin components (used by the plugin's collections)
import { StatusCell, ErrorDisplay, ReadOnlyBanner } from '@xtr-dev/payload-automation/client'

// Types only
import type { WorkflowsPluginConfig, SeedWorkflow, TriggerResult } from '@xtr-dev/payload-automation'
```

## Collections

| Collection | Slug | Description |
|------------|------|-------------|
| Triggers | `automation-triggers` | Reusable trigger definitions: collection hook, global hook, scheduled, webhook, manual |
| Steps | `automation-steps` | Reusable step definitions: a step type plus its `config` (input) |
| Workflows | `workflows` | References triggers and steps; each workflow step has a `slug`, optional `inputOverrides`, `condition` and `dependencies`. `runAs` decides whose access the steps act with (see [Run As](#run-as)) |
| Workflow Runs | `workflow-runs` | Execution history |

Collection hook and global hook triggers share one `hook` field. Globals have fewer hooks than collections (`afterChange`, `afterRead`, `beforeValidate`, `beforeChange`, `beforeRead`, `beforeOperation`), so saving a global hook trigger with any other hook, such as `afterDelete`, is refused with a validation error on `hook`.

### Hooks and database transactions

Payload runs collection and global hooks inside the database transaction of the operation that fired them, when the database uses transactions: always on Postgres, on MongoDB when it is a replica set, and on SQLite only with the adapter's `transactionOptions`.

A workflow triggered from a hook inside a transaction starts when that transaction has committed:

- Its steps see the committed document, and a `workflow-runs` document exists only for operations that really happened.
- If the operation fails and is rolled back, no workflow starts and no run is stored.
- The operation still waits for the workflow (with the default `execution.mode: 'inline'`): `payload.create()` or the REST request returns after the last step, as it does without transactions.
- When several operations share one transaction (you pass the same `req` to nested Local API calls), their workflows all start when the outermost operation commits, in the order they were triggered.
- This also holds for the `before*` hooks: with a transaction, a workflow triggered by `beforeChange` runs after the change is stored. The trigger `condition` is still evaluated in the hook, on the hook's arguments.

Without a transaction (SQLite by default, a standalone MongoDB, hooks of read operations) the workflow runs inside the hook as before.

When the request of the hook still carries a transaction that the database has already ended, no workflow is started and a warning is logged (`Workflow not started: the database transaction of the request that fired the trigger has already ended…`). This happens when another operation that shared the transaction failed and rolled it back, or the database aborted it, and the change the hook reports is then not stored. It also happens when an operation is given a copy of a request kept from an earlier operation; pass the live request, or one without a `transactionID`, instead.

The plugin learns about the commit or rollback from the database adapter's `commitTransaction` and `rollbackTransaction`, which Payload calls for every transaction (through [`@xtr-dev/payload-tx`](https://github.com/xtr-dev/payload-tx), which is installed with the plugin). If your own code ends a transaction another way (through a reference to those methods taken before the plugin loaded, or on the database client directly), the plugin notices within a few seconds that the transaction is gone and runs the waiting workflows, with a warning in the log, because it cannot tell whether the transaction was committed.

With `execution.mode: 'queue'` nothing is deferred: the `pending` run and its job are written inside the transaction, so they are stored or rolled back together with the operation, and the steps run later in your job runner.

### Databases without transactions

A workflow run writes several documents: the run, a job per step, and whatever its steps change. On a database without transactions a failure halfway leaves the earlier writes in place, and Payload's adapters run without transactions silently: SQLite unless the adapter has `transactionOptions`, MongoDB unless the server is a replica set and the connection URL names it (`?replicaSet=rs0`). The plugin therefore checks the database when Payload starts and logs one warning when it has no transactions, for example:

```
Writes spanning several documents are not atomic on this database (SQLite). Reported for: @xtr-dev/payload-automation. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.
```

The check opens a transaction and rolls it back at once, so it writes nothing. If you run without transactions on purpose, set the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` to `true` or `1`. The warning comes from `@xtr-dev/payload-tx` and is logged once per Payload instance, also when other plugins that use that library are installed; it then names all of them.

A trigger's `condition` and a workflow step's `condition` are bare JSONata expressions (no `{{ }}`). A trigger whose condition is false skips the workflow; a step whose condition is false is recorded as `skipped`.

## Expressions

Step inputs use JSONata. A string is evaluated only when the **whole** value is wrapped in `{{ }}`; anything else is passed through as a literal. To build a string, concatenate inside one expression:

```typescript
{
  to: '{{trigger.doc.email}}',
  subject: '{{"Order " & trigger.doc.id & " confirmed"}}',
  body: { orderId: '{{trigger.doc.id}}', total: '{{$sum(trigger.doc.items.price)}}' },
  // Not evaluated: 'Order {{trigger.doc.id}} confirmed'
}
```

Objects and arrays are evaluated value by value.

### Available Context

| Path | Description |
|------|-------------|
| `trigger.type` | `'collection'`, `'global'`, `'webhook'`, `'scheduled'`, or the trigger type passed to `triggerWorkflowById` / `triggerCustomWorkflow` |
| `trigger.doc`, `trigger.previousDoc`, `trigger.operation` | Hook arguments, as Payload passes them to the hook |
| `trigger.collection` / `trigger.global` | Slug of the collection or global |
| `trigger.req` | `{ user, locale, fallbackLocale }` only; the rest of the request is not exposed |
| `trigger.body`, `trigger.query` | Webhook JSON body (also as `trigger.doc`) and query parameters |
| `trigger.scheduledAt`, `trigger.firedAt` | Scheduled triggers (see [Scheduled Triggers](#scheduled-triggers)) |
| `trigger.data` | Data passed to `triggerWorkflowById` / `triggerCustomWorkflow` |
| `trigger.firedTrigger` | The `automation-triggers` document that fired |
| `steps.<slug>.output`, `steps.<slug>.state` | Output and state (`succeeded`, `failed`, `skipped`) of an earlier step |

Steps are keyed by their `slug`, and also by their display name. Hyphenated slugs must be backtick-quoted, because JSONata parses an unquoted `-` as subtraction: `` {{steps.`fetch-user`.output.name}} ``.

### Custom Functions

| Function | Description |
|----------|-------------|
| `$now()` / `$timestamp()` | Current time as an ISO string / in ms |
| `$uuid()` | UUID v4 |
| `$default(value, fallback)` | `fallback` when `value` is null or undefined |
| `$coalesce(a, b, ...)` | First non-null value |
| `$json(string)` / `$stringify(value)` | Parse / serialize JSON |
| `$keys(obj)`, `$values(obj)`, `$has(obj, key)` | Object helpers |
| `$env('PUBLIC_*')` | Environment variables with a `PUBLIC_` prefix only |

Expressions time out after 5 seconds. See the [JSONata docs](https://docs.jsonata.org) for the built-in functions.

## Step Dependencies

Each workflow step has a `slug`. `dependencies` lists the slugs a step waits for; steps whose dependencies are done run together in parallel.

Steps that run in parallel do not share a database transaction. Every step reads and writes in transactions of its own, so a step that fails does not undo what another step of the same batch wrote.

A workflow's step slugs must be unique and not empty. Saving a workflow in which two steps share a slug, through the admin panel, REST, GraphQL or the Local API (drafts included), is refused with a validation error on the `slug` field of the later step, for example `steps.2.slug: The slug "fetch" is already used by step 1 of this workflow`. Slugs are compared exactly, so `Fetch` and `fetch` are different. The check runs when a workflow is created and when an update changes its step slugs. A workflow stored with duplicate slugs by an earlier version is not touched: it keeps running as before and can still be saved, until its step slugs are changed, and then they have to be unique.

```typescript
steps: [
  { name: 'Fetch User', slug: 'fetch-user', type: 'http-request-step', input: { url: 'https://api.example.com/user' } },
  { name: 'Fetch Orders', slug: 'fetch-orders', type: 'http-request-step', input: { url: 'https://api.example.com/orders' } },
  {
    name: 'Generate Report',
    slug: 'generate-report',
    type: 'http-request-step',
    dependencies: ['fetch-user', 'fetch-orders'],
    input: {
      url: 'https://api.example.com/reports',
      method: 'POST',
      body: {
        user: '{{steps.`fetch-user`.output.data}}',
        orders: '{{steps.`fetch-orders`.output.data}}',
      },
    },
  },
]
```

A dependency on a slug that doesn't exist, or a cycle, fails the run. When a step fails (after its last retry, see [Retries and Timeout](#retries-and-timeout)), the workflow's `errorHandling` decides what happens: `stop` (default) and `retry` fail the run, `continue` runs the remaining independent steps and skips the steps that depend on the failed one, directly or through other skipped steps. A skipped step is recorded with status `skipped` and an `output.reason` such as `Dependency "fetch-user" failed`. A dependent step with its own `condition` is not skipped automatically; its condition decides, so a step with `dependencies: ['fetch-user']` and the condition `` steps.`fetch-user`.state = 'failed' `` runs only when `fetch-user` fails. The run ends as `completed`.

Step outputs are captured as the task handler returns, so they work with Payload's default `jobs.deleteJobOnComplete: true`. The exception is a task whose `handler` is a module path string (or a task added to the config after this plugin runs): its output is read back from the job, so it is only available when completed jobs are kept (`deleteJobOnComplete: false`).

## Retries and Timeout

### Retries

A failed step can be retried. Which settings apply to a step:

| Step (`automation-steps`) | Workflow `errorHandling` | Retries |
|---|---|---|
| `retryOnFailure: true` | any | the step's `maxRetries` and `retryDelay` |
| `retryOnFailure: false` (default) | `retry` | the workflow's `maxRetries` and `retryDelay` |
| `retryOnFailure: false` (default) | `stop` or `continue` | none |

- `maxRetries` is the number of retries after the first attempt, so `3` means up to 4 attempts. Empty means 3; `0` means no retries. A step with `retryOnFailure: true` and `maxRetries: 0` is never retried, also in a workflow with `errorHandling: 'retry'`.
- `retryDelay` is the wait before each retry in milliseconds (empty means 1000). The delay is fixed; there is no backoff.
- A step only counts as failed after its last attempt failed. Only then does `errorHandling` apply: `stop` fails the run, `continue` skips the step's dependents and carries on, and `retry` fails the run like `stop`. So `errorHandling: 'retry'` is `stop` plus a default retry policy for every step of the workflow.
- Every attempt is a separate job in `payload-jobs` with the same resolved input; the step's condition and input expressions are evaluated once, before the first attempt.
- The step result on the run records `attempts`, `retryCount` (`attempts - 1`) and `lastError`, the error of the most recent failed attempt, which is kept when a later attempt succeeds. Each failed attempt that is retried also adds a `warn` entry to the run's `logs`.
- The plugin does the retrying, not Payload: `retries` on a task's own config is ignored for a task run as a workflow step, and the job of a failed attempt is cancelled so a job runner does not run it again outside the run. The `http-request-step` inputs `retries` and `retryDelay` are separate: they repeat the HTTP request inside one attempt.

Where the delay is spent depends on the [execution mode](#plugin-configuration):

- `inline` (default): the run waits inside the hook or call that fired the trigger, for every delay. Keep `maxRetries × retryDelay` short, or use queue mode.
- `queue`: a delay up to `execution.maxInProcessRetryDelay` (default 5000 ms) is waited inside the `automation-workflow-run` job. For a longer delay the run is saved with status `pending`, the waiting step gets `nextRetryAt`, and a new `automation-workflow-run` job is queued with Payload's `waitUntil`; the run continues from its stored step results when a job runner picks that job up, so no runner is blocked while waiting. The retry therefore happens at the first job-runner pass after `nextRetryAt`, and expressions of later steps see the stored (serialized) step outputs.

`retryWorkflowRun` (below) is something else: it starts a new run from a finished one.

### Timeout

A workflow's `timeout` (milliseconds, default `300000`; `0` or empty for no limit) limits the whole run, counted from the moment its steps start, including retries, retry delays and the time a queued run is paused for a retry. There is no per-step timeout.

When the time is up, the run ends as `failed` with the error `Workflow timed out after <n> ms`, whatever `errorHandling` is. Steps that were running are recorded as `failed` with a `Step timed out: ...` error, steps that had not started stay `pending`, and no further step or retry starts.

A running task handler cannot be interrupted: Payload gives task handlers no cancellation signal, so an HTTP request or database write already under way still finishes. The plugin cancels the step's job, so Payload discards its result and never runs it again, and whatever the handler returns later is not written to the run. Give long-running custom tasks their own limit (the `http-request-step` has a `timeout` input).

## Step Types

Steps are ordinary [Payload tasks](https://payloadcms.com/docs/jobs-queue/tasks) and run through Payload's job queue. The built-in ones:

| Type | Input |
|------|-------|
| `http-request-step` | `url`, `method` (GET, POST, PUT, DELETE, PATCH), `headers`, `body`, `timeout`, `authentication` (bearer, basic, API key header), `retries`, `retryDelay`. Output: `status`, `statusText`, `headers`, `body`, `data`, `duration` |
| `create-document` | `collectionSlug`, `data`, `draft`, `locale` |
| `read-document` | `collectionSlug`, `id` or `where`, `limit` (default 10), `sort`, `locale`, `depth`. Output: `docs` (always a list), `doc` (a single document: the one with that `id`, or the first match of `where`, `null` when nothing matched), `totalDocs` |
| `update-document` | `collectionSlug`, `id`, `data`, `draft`, `locale` |
| `delete-document` | `collectionSlug`, `id` or `where` |
| `send-email` | `to`, `from`, `subject`, `text`, `html`, `cc`, `bcc` (uses Payload's email adapter) |

### Custom Steps

Any `TaskConfig` works as a step:

```typescript
import type { TaskConfig } from 'payload'

export const SlackNotificationStep: TaskConfig<'slack-notification'> = {
  slug: 'slack-notification',
  label: 'Send Slack Message',
  inputSchema: [
    { name: 'channel', type: 'text', required: true },
    { name: 'message', type: 'textarea', required: true },
  ],
  outputSchema: [{ name: 'messageId', type: 'text' }],
  handler: async ({ input }) => {
    const response = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.SLACK_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ channel: input.channel, text: input.message }),
    })
    const data = await response.json()
    return { output: { messageId: data.ts }, state: 'succeeded' }
  },
}

workflowsPlugin({ steps: [SlackNotificationStep] })
```

A step that reads or writes documents should act with the access the workflow runs as: see [Custom steps](#custom-steps) under Run As.

## Webhook Triggers

Create a trigger of type **Webhook** with a path and a secret, and reference it from a workflow. The plugin serves:

```
POST /api/automation/webhooks/<webhookPath>
```

Every request must carry the trigger's secret, in an `X-Webhook-Secret` header or as an `Authorization: Bearer` token. Requests without a valid secret get a 401 and start nothing:

```bash
curl -X POST https://your-app.com/api/automation/webhooks/my-webhook \
  -H "X-Webhook-Secret: your-secret" \
  -H "Content-Type: application/json" \
  -d '{"orderId": "abc-123"}'
```

Only a SHA-256 hash of the secret is stored, so it is never returned by the API or shown again after saving. To rotate it, enter a new secret; leaving the field empty keeps the current one. Use a long random value (for example `openssl rand -hex 32`): a fast hash does not protect a short, guessable secret. Seeded webhook triggers take theirs from `parameters.webhookSecret`.

The response lists each workflow the call reached and whether it was `triggered`, `skipped` (condition false) or `failed`.

## Scheduled Triggers

A trigger of type **Scheduled (Cron)** runs its workflows on a cron expression (`schedule`, e.g. `0 9 * * *`; a leading seconds field is optional) in the trigger's `timezone` (an IANA name such as `Europe/Amsterdam`; empty means the server's timezone). Invalid expressions and timezones are rejected on save.

The plugin fires them from a Payload job task, `automation-scheduled-triggers`, which Payload's scheduler queues every `tick` (default every minute). **Nothing fires unless your app runs Payload's job queue with scheduling**, using one of:

```typescript
// Long-running server. The queue must match scheduledTriggers.queue ('default' unless set).
buildConfig({
  jobs: { autoRun: [{ cron: '* * * * *', queue: 'default' }] },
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

Next.js bundles `instrumentation.ts` separately from your routes, so the plugin's code is loaded twice in the server process. That is supported: workflows started from a route or server action (`triggerWorkflowById`, `triggerCustomWorkflow`) work on the Payload instance that `register()` created, step outputs included.

Other ways to run the queue:

- Serverless: call `GET /api/payload-jobs/run?queue=default` from an external cron (e.g. Vercel Cron) at least as often as the tick. It requires a logged-in user by default, so set `jobs.access.run` to accept your cron's credentials (for example, compare the `Authorization` header with a `CRON_SECRET` environment variable).
- Your own runner: `await payload.jobs.handleSchedules()` then `await payload.jobs.run()`. Or skip Payload's scheduler and call `runScheduledTriggers(payload)` from `@xtr-dev/payload-automation/server`.

How firing works:

- On each tick, every trigger whose next occurrence after its `lastFiredAt` has passed fires once. Each occurrence is claimed with an atomic update first, so overlapping ticks and multiple server instances don't fire it twice. The claim only succeeds while `lastFiredAt` still has the value the tick read, so a trigger that was saved with a new schedule in the meantime waits for the next tick. Firing is at most once: a crash between the claim and the run skips that occurrence.
- Occurrences missed during downtime fire once in total, not once each. A new or changed schedule starts counting from the save time, so past occurrences are never backfilled.
- Occurrences that pass while a workflow is disabled, or whose condition is false, are consumed, not fired later.
- Every fired occurrence stores a run. A trigger condition is evaluated before any step runs and only sees the schedule's own data, so it cannot skip a tick that turns out to have nothing to do; use the workflow's [`discardRunWhen`](#keeping-idle-runs-out-of-the-history) to keep those runs out of the history.
- Precision is the tick: with the default, up to about a minute late.

Expressions see `trigger.type` (`'scheduled'`), `trigger.scheduledAt` (the occurrence being fired), `trigger.firedAt`, `trigger.previousFiredAt`, `trigger.schedule`, `trigger.timezone` and `trigger.firedTrigger`.

Database schema: scheduled triggers add `timezone` and `last_fired_at` to `automation-triggers`, and the scheduled task makes Payload add its `payload-jobs-stats` global. Postgres and SQLite need a migration; MongoDB needs nothing.

## Keeping Fields Out of Runs

A hook or a document step hands the workflow documents as the Local API reads them: every field, including ones the collection hides from its own readers, such as a token with `access: { read: () => false }`. Without a policy the run stores those documents, where everyone who may read `workflow-runs` sees them, and an expression can copy any field into another document. `fieldPolicy` gives a collection or global one of two rules:

```typescript
workflowsPlugin({
  fieldPolicy: {
    collections: {
      // Allowlist: workflows see only these fields of an order.
      orders: { allow: ['number', 'status', 'total', 'customer', 'items.sku', 'items.quantity'] },
      // Denylist: these fields of a customer are kept out of what is stored.
      customers: { deny: ['vatNumber', 'billing.iban'] },
    },
    globals: { settings: { deny: ['apiSecret'] } },
    // Also leave out every field the config itself restricts.
    hiddenFields: true,
  },
})
```

**Which should I use?** An allowlist for a collection that holds secrets: a field added to it later is hidden until you list it, and no expression can read an unlisted field in any mode. A denylist for the odd field in a collection that is otherwise fine to show: everything else keeps working without a list to maintain.

| | `{ allow: [...] }` | `{ deny: [...] }` |
|---|---|---|
| Fields workflows see | The listed ones, plus `id`, `createdAt`, `updatedAt` and, on a collection with drafts, `_status` (in array rows and blocks: `id` and `blockType`). Everything else is absent: the key is not there. | All but the listed ones. |
| Stored runs, step inputs that copy a document, step outputs, job logs | Unlisted fields are absent. | Listed fields are absent. |
| Conditions and step inputs of a run (the live context) | Unlisted fields are absent, always. | With `execution.mode: 'inline'` a condition or step input can still read a denied field of the trigger document by naming it, `{{trigger.doc.accessToken}}`; that value is then an ordinary step input and stored as one. Set `hideFromExpressions: true` to remove denied fields here too. In `queue` mode and in a run started by `retryWorkflowRun`, steps read the stored trigger data and never see them. |

- Paths use dot notation. A path through an array or blocks field applies to every row (`items.sku`); a path to a group, array, blocks field or named tab covers everything below it. Array indexes are not supported.
- A collection has one rule. `{ allow, deny }` on the same slug is rejected with an error when the config is built. Collections and globals without a rule are not touched.
- `hiddenFields: true` adds, for every collection and global, the fields with `hidden: true` and the fields with an `access.read` function. The function is not called: a run is read by other people than the one who triggered it, so a field with read access control is left out for everybody. It wins over an allowlist that names such a field (a warning at startup says so). It is off by default because existing workflows may rely on such fields being stored.
- `hideFromExpressions: true` removes denied and hidden fields from the live context too. Allowlists do not need it.

### Where a rule applies

A rule belongs to the collection, not to the place a document enters the workflow. The plugin follows the Payload config from the document it is given into every document populated inside it, through relationship, upload and join fields (single, `hasMany` and polymorphic; inside groups, arrays, blocks, tabs and localized fields; and uploads, relationships and internal links embedded in rich text), to any depth, and applies each collection's own rule to each document it finds. A read-document step on `payments` with `depth: 1` therefore returns the payment's order without the fields the `orders` rule removes.

A path can also be written through a relationship field: `customer.email` in the rule of `orders`. It applies to the customer when the order holds the populated document instead of an id, and it applies in addition to the `customers` rule, never instead of it:

```typescript
fieldPolicy: {
  collections: {
    orders: { allow: ['number', 'customer.email'] },
    customers: { deny: ['email'] },
  },
}
```

Here `trigger.doc.customer` of an order keeps only its `id`: the `orders` rule narrows the populated customer to `email`, and the `customers` rule then removes `email`. With `orders: { allow: ['number', 'customer'] }` the populated customer keeps every field the `customers` rule leaves. Under an allowlist a populated document narrowed this way keeps its `id` but not `createdAt`, `updatedAt` or `_status`, unless the path lists them. A path through a relationship has no effect on a customer the workflow reaches another way (a read-document step on `customers`, a relationship from another collection); to hide a field of a customer everywhere, put it in the `customers` rule.

| Where | What is cleaned |
|---|---|
| Collection and global hook triggers | `doc`, `previousDoc`, `originalDoc`, `data`, `args.data`, and an afterOperation `result` (the document itself, or `result.docs`, `result.doc` and `result.user`), in the run's `triggerData`, `inputs` and `context`. |
| The acting user of a hook trigger | `trigger.req.user`, by the rule of the user's auth collection. |
| Step inputs | A document, or part of one, that an expression copies as a whole (`{{trigger.doc}}`, `{{trigger.doc.order}}`, `{{trigger}}`). So are the stored `stepResults`, the job in `payload-jobs` and the `debug` log of queued jobs. |
| Step outputs | For a step whose input has a `collectionSlug` and whose output has `doc` or `docs` (the built-in read, create, update and delete document steps): cleaned before Payload logs the output on the job, before it is stored on the run, and before later steps see it. |
| Retried and queued runs | The policy in force when the run executes is applied again to the stored trigger data and to step outputs reused by `retryWorkflowRun`, so a run stored before the policy existed does not bring a field back. |

### Not covered

The plugin can only clean a value when it knows which collection it belongs to. It does not know that for:

- the `data` of manual, webhook and scheduled triggers, and the `{ id, email }` user of a manual trigger;
- the output of custom steps and of the HTTP request step. A custom step that returns documents can clean them itself:

  ```typescript
  import { applyFieldPolicy } from '@xtr-dev/payload-automation/server'

  const { docs } = await req.payload.find({ collection: 'orders', req })
  return { output: { orders: applyFieldPolicy(req.payload, { collection: 'orders' }, docs) }, state: 'succeeded' }
  ```

- documents inside a `json` field, and block fields inside rich text;
- a task whose handler is a module path string: its output is cleaned on the run, but Payload has already logged it on the job;
- runs stored before the policy was set. They keep what they hold until they are deleted.

The policy only decides what comes back into the workflow, not what a step may do. In a workflow that runs as `system` a step acts with full access: a read-document step can query on a hidden field, and an update-document step can write one. To limit what steps may do, let the workflow run as a user (see [Run As](#run-as)); the policy is then applied on top of that user's access.

### Noticing a field that is not there

An expression that reads a removed field does not fail, it gets no value. To make that visible the plugin compares the paths in step conditions, step inputs, trigger conditions and `discardRunWhen` with the policy, and warns once per workflow and path, in the server log and in the `logs` of the run that noticed it:

```
Workflow "Shop order paid", step "notify", reads "steps.read-payment.output.doc.order.accessToken", which the field policy removes ("accessToken" is not on the allowlist of collection "orders"), so it gets no value
```

The check reads the expression text, not the data, and runs once per workflow step per process. It follows plain paths from `trigger.doc` (and `previousDoc`, `originalDoc`, `data`) and from `steps.<slug>.output.doc` / `.docs` of document steps. A field reached through a variable, a wildcard, a function or a polymorphic relationship is not noticed.

### `redactFields`

`redactFields` is the earlier form of this option and keeps working unchanged. Each of its lists is a denylist:

```typescript
redactFields: { collections: { orders: ['accessToken'] }, hiddenFields: true, hideFromExpressions: true }
// is the same as
fieldPolicy: { collections: { orders: { deny: ['accessToken'] } }, hiddenFields: true, hideFromExpressions: true }
```

Both options can be set; denylists for the same slug are merged. A slug with an allowlist in `fieldPolicy` must not also appear in `redactFields`: that is rejected when the config is built. Like every rule, a `redactFields` list applies to documents reached through relationships; in 0.7 it only applied to the document the plugin was handed.

## Triggering From Code

Workflows with a trigger of type **Manual** can be started from server code:

```typescript
import { triggerWorkflowById, triggerCustomWorkflow } from '@xtr-dev/payload-automation/server'

// One workflow. The data is available as trigger.data.
const result = await triggerWorkflowById(payload, workflowId, 'manual', { source: 'import' })
if (result.status === 'failed') {
  console.error(result.error, result.runId)
}

// Every enabled workflow with a manual trigger
const results = await triggerCustomWorkflow(payload, { data: { source: 'import' } })
```

`triggerCustomWorkflow` only starts workflows with a **Manual** trigger. Trigger types are fixed (collection hook, global hook, scheduled, webhook, manual); there are no custom trigger types. To give a group of workflows their own event, give them a manual trigger and tell them apart with a trigger `condition` on the data you pass, for example `trigger.data.source = "import"`.

`triggerWorkflowById` throws, without creating a run, when the workflow doesn't exist, has no trigger of that type, or is disabled. Once a run exists it resolves to `{ status: 'triggered' | 'failed', runId, workflowId, workflowName, error?, discarded? }` instead of throwing (`discarded` is explained under [Keeping Idle Runs Out of the History](#keeping-idle-runs-out-of-the-history)).

### Inside a database transaction

Both functions take a `req` (`triggerWorkflowById(payload, id, type, data, req)`, `triggerCustomWorkflow(payload, { req })`). When that `req` is part of an open database transaction, for example the `req` of a collection hook on Postgres, the steps cannot run before the call returns: every step is a Payload job, and Payload's job runner cannot use a job that an open transaction has written. The workflow then starts when the transaction has committed, like a [hook-triggered workflow](#hooks-and-database-transactions), and the call resolves right away to a deferred result:

```typescript
const result = await triggerWorkflowById(payload, workflowId, 'manual', { orderId }, req)
// { deferred: true, status: 'triggered', runId: '', workflowId, workflowName, completion }

if (result.deferred) {
  // After the transaction has ended:
  const outcome = await result.completion
  // null: the transaction was rolled back, no run was started or stored.
  // Otherwise the usual result, with the real runId and status 'triggered' or 'failed'.
}
```

- `runId` is an empty string, because no run exists yet, and `status: 'triggered'` only says the workflow was accepted. Use `completion` for the outcome.
- Do not await `completion` before the transaction has ended: it only settles after the commit or rollback. In a hook, the operation that owns the transaction commits after your hook returns, so awaiting it inside the hook never finishes.
- The commit itself waits for the run (`payload.db.commitTransaction`, or the operation that owns the transaction), so the operation still returns after the last step.
- `completion` rejects only where the direct call would have thrown after its checks: when the run could not be created. You can ignore the promise; a rejection is logged and never becomes an unhandled rejection.
- The checks that throw (unknown workflow, no trigger of that type, disabled) still throw from the call itself.
- With `execution.mode: 'queue'` nothing is deferred: the `pending` run and its job are written inside your transaction, and the result is the same as outside a transaction.
- Without a `req`, or with a `req` that has no transaction, nothing changes: the steps run before the call returns and the result has no `deferred` or `completion`.
- A `req` that still carries a transaction the database has already ended (a copy of a request kept past its operation, or a transaction that was rolled back underneath it) starts nothing: there is no commit left to wait for, and the changes made with that request may not be stored. `triggerWorkflowById` and `retryWorkflowRun` throw, `triggerCustomWorkflow` and `runScheduledTriggers` return a result with `status: 'failed'` and the reason in `error` for each workflow.

`runScheduledTriggers(payload, { req })` and `retryWorkflowRun(payload, runId, { req })` defer in the same way. `runScheduledTriggers` returns results with `deferred: true` and `completion`, without a `runId`; when the transaction is rolled back the trigger's claim is rolled back too, so the occurrence fires on a later tick. For `retryWorkflowRun` see [Retrying a Run](#retrying-a-run). `WorkflowExecutor.execute` does not defer: call it with a request outside a transaction.

## Execution Tracking

Every execution is stored in `workflow-runs` with the trigger data, per-step results (slug, name, status, input, output, error, duration, attempts, lastError), logs and the final status. `findStepResult(run.stepResults, slug)` from `/server` picks one step's result by slug; runs stored before step results recorded their slug are matched on the step name instead (pass it as a third argument when it differs from the slug). Postgres and SQLite need a migration for the `slug`, `attempts`, `last_error` and `next_retry_at` columns on the step results table; MongoDB needs nothing.

```typescript
const runs = await payload.find({
  collection: 'workflow-runs',
  where: { workflow: { equals: workflowId }, status: { equals: 'completed' } },
  sort: '-createdAt',
})
```

A run always ends as `failed` when it fails, even if the write that records the failure is rejected (a hook on `workflow-runs` throws, or a step result no longer fits the schema). The plugin then stores only `status`, `completedAt` and `error`, and `error` says that the step results, context and logs are missing and why. If a hook rejects that write too, the three fields are written through the database adapter, so `workflow-runs` hooks do not run for it.

### Keeping Idle Runs Out of the History

A workflow that polls for work, such as a scheduled workflow whose step usually finds nothing, stores a run on every tick. To keep only the runs that did something, give the workflow a `discardRunWhen` expression (the **Run History** section of the workflow in the admin panel, or `discardRunWhen` on a [seeded workflow](#seeding-template-workflows)):

```typescript
{
  slug: 'release-unpaid-orders',
  name: 'Release unpaid orders',
  triggers: [{ type: 'scheduled', parameters: { schedule: '* * * * *' } }],
  steps: [{ name: 'Release', slug: 'release', type: 'release-unpaid-orders' }],
  // The custom step returns output: { released: <number of orders> }
  discardRunWhen: 'steps.release.output.released = 0',
}
```

It is a bare JSONata expression (no `{{ }}`) with the same [context](#available-context) as a step condition, evaluated once all steps have finished. When it is true, the run is deleted from `workflow-runs` instead of being stored as `completed`. With the built-in read step, `$count(steps.find.output.docs) = 0` does the same; `steps.notify.state = "skipped"` discards runs in which a conditional step did not run.

- The default is empty: every run is kept.
- A run that failed, and a run that completed with a failed step (`errorHandling: 'continue'`), is always kept.
- An expression that fails to evaluate counts as false, so the run is kept.
- The run exists while it is in progress, so it can show up in the history until it finishes. The step jobs of a discarded run that are still in `payload-jobs` (all of them with `jobs.deleteJobOnComplete: false`, otherwise only the jobs of failed attempts) are deleted with it.
- `triggerWorkflowById`, `triggerCustomWorkflow` and `runScheduledTriggers` report a discarded run with `discarded: true`; its `runId` no longer refers to a stored run. In queue mode the run is discarded later, by the job that runs its steps, so the result of the call does not have the flag.
- `retryWorkflowRun` always keeps the run it returns.
- Postgres and SQLite need a migration for the `discard_run_when` column on the workflows table (and its versions table); MongoDB needs nothing.

### Retrying a Run

`retryWorkflowRun` runs the workflow again from a run's stored `triggerData` and returns the new `workflow-runs` document. The original run is not changed. A step that fails again doesn't make the call throw; check `status` on the returned run.

```typescript
import { retryWorkflowRun } from '@xtr-dev/payload-automation/server'

// Run every step again
const rerun = await retryWorkflowRun(payload, failedRunId)

// Or reuse the stored output of the steps that already succeeded
const resumed = await retryWorkflowRun(payload, failedRunId, { resumeFromFailedStep: true })
```

With `resumeFromFailedStep`, a succeeded step is only reused when it is at the same position, references the same step document and has the same slug as in the original run (runs stored before step results recorded their slug skip the slug check). The retry uses the workflow's current definition and does not check the trigger condition again. It refuses runs that are still `pending` or `running`, and always runs inline, also with `execution: { mode: 'queue' }`.

With `options.req` inside an open database transaction the retry starts when that transaction has committed (see [Inside a database transaction](#inside-a-database-transaction)). The call then resolves to a placeholder instead of a run: `{ deferred: true, status: 'deferred', id: '', completion }`. After the transaction has ended, `completion` resolves to the new run, or to `null` when the transaction was rolled back.

## Seeding Template Workflows

`seedWorkflows` creates read-only workflows (with their triggers and steps) on startup:

```typescript
import type { SeedWorkflow } from '@xtr-dev/payload-automation'

const seedWorkflows: SeedWorkflow[] = [
  {
    slug: 'example-welcome-email',
    name: 'Example: Send Welcome Email',
    triggers: [
      {
        type: 'collection-hook',
        parameters: { collectionSlug: 'users', hook: 'afterChange' },
        condition: 'trigger.operation = "create"',
      },
    ],
    steps: [
      {
        name: 'Send Email',
        slug: 'send-email',
        type: 'send-email',
        input: {
          to: '{{trigger.doc.email}}',
          subject: 'Welcome!',
          text: '{{"Thanks for joining, " & trigger.doc.email}}',
        },
        // Optional: retry this step with its own settings.
        retryOnFailure: true,
        maxRetries: 2,
        retryDelay: 5000,
      },
    ],
    // Optional workflow settings.
    errorHandling: 'continue',
    timeout: 60000,
  },
]

workflowsPlugin({ seedWorkflows, steps: [SendEmailStepTask] })
```

A step can declare `retryOnFailure`, `maxRetries` and `retryDelay`, a workflow `errorHandling`, `maxRetries`, `retryDelay` and `timeout` (see [Retries and Timeout](#retries-and-timeout)), `discardRunWhen` (see [Keeping Idle Runs Out of the History](#keeping-idle-runs-out-of-the-history)) and `runAs`. A seeded workflow runs as `system` (full access, see [Run As](#run-as)) unless it declares `runAs: 'trigger-user'`. `runAs: 'author'` is rejected with a `Failed to seed workflow` error, because a workflow defined in code has no author, and so is `'trigger-user'` together with a scheduled or webhook trigger. A setting you leave out gets its default when the workflow is created and is not touched afterwards.

On every startup a seeded workflow is matched by `slug` and, when its definition in code has changed, updated in place. A trigger whose fields changed (but not its type) keeps its document, so earlier runs still link to it, unless another workflow shares that trigger. Step slugs (by default the slugified step name) must be unique within a workflow; a definition where two steps share one is rejected with a `Failed to seed workflow` error. Seeded workflows can't be updated or deleted through the admin UI or API. See [docs/SEEDING_WORKFLOWS.md](./docs/SEEDING_WORKFLOWS.md) for the full format.

## Plugin Configuration

```typescript
type WorkflowsPluginConfig = {
  // false returns the Payload config unchanged. Default: true.
  enabled?: boolean

  // Collections/globals whose hooks can fire triggers. `true` registers
  // afterChange, afterDelete and afterRead (globals: afterChange, afterRead);
  // an object registers only the hooks set to true. Unknown hook names log a warning.
  collectionTriggers?: { [slug: string]: true | { [hook: string]: true } }
  globalTriggers?: { [slug: string]: true | { [hook: string]: true } }

  // Step types available to workflows (Payload TaskConfig objects).
  steps?: TaskConfig[]

  // Read-only workflows created on startup (see "Seeding Template Workflows").
  seedWorkflows?: SeedWorkflow[]

  // Per-collection access overrides (see "Access Control").
  access?: Partial<Record<
    'workflows' | 'automation-triggers' | 'automation-steps' | 'workflow-runs',
    Partial<CollectionConfig['access']>
  >>

  // 'inline' (default) runs the steps inside the hook or call that fired the
  // trigger, so that request waits for them (a hook inside a database
  // transaction starts them once it has committed, see "Hooks and database
  // transactions"). 'queue' records a pending run and
  // queues one `automation-workflow-run` job on `queue` (default 'default');
  // the steps run when your job runner processes it, using the stored
  // triggerData snapshot and the job runner's request. Whose access they act
  // with is the workflow's "Run as" setting in both modes.
  // maxInProcessRetryDelay (ms, default 5000, queue mode only): a step retry
  // delay longer than this pauses the run and re-queues it with `waitUntil`
  // instead of waiting inside the job. See "Retries and Timeout".
  execution?: { mode?: 'inline' | 'queue'; queue?: string; maxInProcessRetryDelay?: number }

  // The automation-scheduled-triggers task, scheduled every `tick`
  // (default '* * * * *') on `queue` (default 'default'). false registers no
  // task; scheduled triggers then only fire via runScheduledTriggers(payload).
  scheduledTriggers?: false | { tick?: string; queue?: string }

  // Leave user objects (req.user, the trigger's `user`, afterMe's
  // response.user, ...) out of what is stored on workflow-runs, and store
  // triggeredBy as `<collection>:<id>`. Step input expressions then also see
  // those users as undefined; conditions still see them. Default: false.
  stripUserData?: boolean

  // Which fields of your documents workflows may see: per collection or
  // global slug, an allowlist or a denylist of dot paths. See "Keeping
  // Fields Out of Runs". Default: none.
  fieldPolicy?: {
    collections?: Record<string, { allow: string[] } | { deny: string[] }>
    globals?: Record<string, { allow: string[] } | { deny: string[] }>
    hiddenFields?: boolean        // also fields with `hidden: true` or `access.read`
    hideFromExpressions?: boolean // also hide denied fields from conditions and step inputs
  }

  // Earlier form of fieldPolicy: every list is a denylist.
  redactFields?: {
    collections?: Record<string, string[]>
    globals?: Record<string, string[]>
    hiddenFields?: boolean
    hideFromExpressions?: boolean
  }

  // Who may save a workflow that runs as `system` (full access) through the
  // admin panel, REST or GraphQL. Default: nobody. See "Run As".
  runAs?: { allowSystem?: (args: { req: PayloadRequest }) => boolean | Promise<boolean> }

  // How long (ms) hook handlers cache the list of hook triggers. Edits through
  // this Payload instance clear it immediately; the TTL bounds how long edits
  // from other processes take to apply. 0 disables caching. Default: 60000.
  triggerCacheTTL?: number

  // Extra info-level logging of queued step jobs.
  debug?: boolean
}
```

`fieldPolicy` (and its earlier form `redactFields`) keeps fields of your own collections out of runs, see [Keeping Fields Out of Runs](#keeping-fields-out-of-runs). Independent of `stripUserData` and the field policy, auth secrets (`hash`, `salt`, `password`, reset and verification tokens, API keys) are removed from step inputs, outputs and stored runs, and session tokens are never stored. Stripping works on object keys: a scalar you pick out explicitly (`{{trigger.previousDoc.hash}}`) is stored like any value, and a task's own output in its `payload-jobs` log is written by Payload as-is.

## Access Control

By default every operation on the automation collections, reads included, requires a user who can access /admin: a user from `config.admin.user` who also passes that collection's `access.admin`, if defined. Workflows run HTTP requests, and document writes with the access their [Run as](#run-as) setting gives them, step configs can hold credentials, and runs hold response bodies, so a user from any other auth collection is not enough. The plugin's own reads and writes (seeding, execution) use the Local API and are unaffected.

Override any operation per collection; operations without an override keep the default:

```typescript
workflowsPlugin({
  access: {
    'automation-steps': {
      read: ({ req }) => Boolean(req.user),
    },
  },
})
```

Read-only (seeded) workflows, and the triggers and steps they reference, can't be updated or deleted through the API. An `update` or `delete` override doesn't lift that lock: the plugin ANDs it with your function.

## Run As

Every workflow has a **Run as** setting (`runAs`) that decides whose access its steps act with:

| `runAs` | The steps act as | Use it for |
|---|---|---|
| `author` | The user who last saved the workflow. | Workflows built in the admin panel. The default for a workflow created there or through REST or GraphQL. |
| `trigger-user` | The user whose request fired the trigger. Public access when nobody was logged in. | Workflows that should do no more than the person causing them could do by hand. Not available with scheduled and webhook triggers, which fire without a user. |
| `system` | Nobody: full access (`overrideAccess: true`). | Workflows that must do what no single user may. Saving one is a permission you grant, see below. The default for seeded workflows, and what workflows stored before this setting existed run as. |

Under `author` and `trigger-user` the built-in document steps (`create-document`, `read-document`, `update-document`, `delete-document`) call the Local API with `overrideAccess: false` and that user. Your collections' access control then decides, as it would for a request by that user:

- Collection access applies to every operation. A step the user may not perform fails, and the run with it (subject to `errorHandling`), with an error that names the mode and the user:

  ```
  Access denied: the workflow runs as its author (users:12), who may not create documents in "orders". (You are not allowed to perform this action.)
  ```

- A query constraint returned by an access function is applied: a read step returns only the documents the user may read, and reading, updating or deleting a single document outside the constraint fails.
- Field access applies: a field the user may not read is absent from a step's output, and a field the user may not write is ignored on create and update.
- Documents populated through relationships (`depth`) are read with the same user's access, at every depth.

The `http-request-step` and `send-email` steps involve no access control and behave the same in every mode. A [field policy](#keeping-fields-out-of-runs) stays the ceiling in every mode, `system` included: it is applied after access control, to whatever the step returned.

### The author

A workflow's author (`runAsAuthor`, a relationship to your auth collections) is set to the logged-in user on every save, whatever the request sends for the field. Editing a workflow therefore makes you its author: it runs with your access from then on, never with that of the user who created it. Code that saves a workflow through the Local API without a user leaves the author as it is.

The user is loaded from the database every time a run starts, so a run uses the account as it is at that moment (its role today, not the role when the workflow was saved). If the account no longer exists, the run is stored as `failed` with an error saying so, and no step runs. An account you deactivate without deleting it still counts as a user; let your access functions refuse it.

### The trigger user

For a collection or global hook, the trigger user is `req.user` of the operation. For `triggerWorkflowById` and `triggerCustomWorkflow` it is the user of the `req` you pass (for `triggerCustomWorkflow` without a `req`, its `user` option, read as an id in the `users` collection). Without a user the run uses public access: what your access functions allow when `req.user` is `null`.

Saving a workflow as `trigger-user` while it has a scheduled or webhook trigger is refused with a validation error on `runAs`, and so is turning the trigger of such a workflow into a scheduled or webhook one (error on the trigger's `type`).

### Who may choose `system`

By default nobody can save a workflow that runs as `system` through the admin panel, REST or GraphQL. Grant it with `runAs.allowSystem`:

```typescript
workflowsPlugin({
  runAs: {
    allowSystem: ({ req }) => req.user?.role === 'super-admin',
  },
})
```

The function is asked on create and on every update of a workflow whose mode is `system` after the save. That includes changing another field of a workflow that already runs as `system`: without the permission such an edit is refused with a validation error on `runAs`, and nothing is saved. To edit it anyway, set **Run as** to `author` or `trigger-user` in the same save; the workflow then runs with that user's access. The plugin refuses rather than switch the mode for you, because a workflow that silently loses access tends to fail later, somewhere else.

Code that calls the Local API without `overrideAccess: false` is not asked: it can already do anything. That is how seeded workflows are saved as `system`. A workflow such code creates without a `runAs` and without a `user` runs as `system`; with a `user` it runs as `author`.

### Triggers and steps of a workflow

What a workflow does is stored in the step documents it references, and when it runs in its triggers; both can be shared between workflows. Editing one of them changes the workflow without saving it, so the same rules apply there. An update of a trigger or step through the admin panel, REST or GraphQL is refused with a 403 when a workflow that uses it:

- runs as `system` and you do not have the `allowSystem` permission, or
- runs as its `author` and you are not that author. Save the workflow first: you become its author, and can then change its triggers and steps.

Triggers and steps used only by `trigger-user` workflows, or by no workflow, are not restricted beyond the collection's access control. Deleting a trigger or step is not restricted either: it can break a workflow, but not make it do something else.

### The trigger document

A hook hands the plugin its documents with every field, whoever made the request. Under `author` and `trigger-user` the plugin reduces `trigger.doc`, `previousDoc`, `originalDoc`, `data`, the acting user and every document populated inside them to what the run's user may read, before the trigger condition is evaluated and before anything is stored:

- A collection (or global) the user may not read at all: its documents keep only `id`, `createdAt`, `updatedAt` and `_status`.
- A collection whose read access returns a query constraint: the plugin looks the documents up with the user's access, and those not returned keep only their `id`. A document that cannot be looked up, because a delete hook fired for it or because it is not stored yet (`beforeChange` on create), is treated the same way.
- A field whose `access.read` refuses the user is removed. The function is called without a document, the way Payload calls it to work out what the admin panel may show. A function that allows a field only on certain documents will usually refuse, so the field is left out of the trigger document even where a read step would return it.

The cost is paid every time a hook reaches such a workflow, before its trigger condition is evaluated (so also when the condition then turns out false): one query to load the user, one call of the read access function and of the field read access functions of each collection that can appear in the trigger document, and one query per collection with a query constraint. Access functions that query the database are therefore queried on every such event. Workflows that run as `system`, and manual, webhook and scheduled triggers, cost nothing extra.

### Queued and retried runs

With `execution.mode: 'queue'` the run stores who it acts as (the mode, and the user's collection and id), never what that user was allowed to do. When a job runner picks the run up, the workflow is read again, the user is loaded again and the trigger data is reduced again. A run whose user was deleted in the meantime fails without running a step.

`retryWorkflowRun` works the same way. Under `trigger-user` the retry acts as the user recorded on the original run, not as the user of the request that asked for the retry; if the original run did not run as `trigger-user` there is no such user, and the retry uses public access. With `resumeFromFailedStep`, step outputs are only reused when the retry acts as the same user in the same mode as the original run; otherwise every step runs again.

### On a run

Each run records `runAs` and `runAsUser` (`{ relationTo, value }`: the auth collection's slug and the user's id, as text, so the record survives the account). Both are shown in the sidebar of the run; the workflow shows **Run as** and its current author in its sidebar. Runs stored before the setting existed have neither and ran as `system`.

### Custom steps

The plugin cannot see into a custom step's handler. A handler that calls the Local API itself acts with full access unless it passes the options on:

```typescript
import { getRunAs } from '@xtr-dev/payload-automation/server'

handler: async ({ input, req }) => {
  const { access, mode, user } = getRunAs(req)
  // access is { overrideAccess, user, req }: spread it into every Local API call.
  const { docs } = await req.payload.find({ collection: 'orders', where: input.where, ...access })
  return { output: { docs }, state: 'succeeded' }
}
```

`getRunAs(req)` takes the `req` the handler was called with. `mode` is the workflow's `runAs`, `user` the loaded user (`null` under `system` and for an anonymous trigger). Under `author` and `trigger-user`, `access` is `overrideAccess: false` with the user and a request that carries it, and `req.user` in the handler is that user too. Under `system`, and for a task that runs outside a workflow, `access` is `{ overrideAccess: true, req, user: req.user }`, which is what a Local API call does by default. `access` already holds the request, so do not pass your own `req` as well: given a `req` that carries a user, the Local API ignores `user: null` and would act as that user for an anonymous run. A task whose `handler` is a module path string is not wrapped by the plugin and always gets `system`.

## Upgrading

### Transaction handling comes from `@xtr-dev/payload-tx`

The plugin's own code for database transactions was replaced by [`@xtr-dev/payload-tx`](https://github.com/xtr-dev/payload-tx), which is installed with the plugin. No schema change and no change to the plugin's options or functions. What you can notice:

- One warning in the log at startup when the database has no transactions (see [Databases without transactions](#databases-without-transactions)). `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true` turns it off.
- A hook or a call (`triggerWorkflowById`, `triggerCustomWorkflow`, `retryWorkflowRun`, `runScheduledTriggers`) whose `req` still carries a transaction that the database has already ended starts no workflow any more: the hook logs a warning, the functions throw or return a failed result (see [Inside a database transaction](#inside-a-database-transaction)). Before, the workflow ran at once, also when the transaction had been rolled back.
- A workflow that was waiting for a commit is also dropped when Postgres or SQLite could not commit the transaction because a statement in it had failed. Before, it ran although nothing was stored.
- Claiming a queued run or a scheduled trigger's occurrence now also moves the `updatedAt` of that `workflow-runs` or `automation-triggers` document.

### Workflows have a "Run as" setting, and new ones run as their author

**Breaking for hosts whose admins build workflows.** A workflow created in the admin panel, or through REST or GraphQL, now runs as its author: its document steps act with the access of the user who last saved it (see [Run As](#run-as)). Before, every workflow acted with full access.

- Existing workflows keep running with full access. They have no `runAs` value, which means `system`; no data migration is needed.
- Seeded workflows (`seedWorkflows`) run as `system` unless their definition declares `runAs: 'trigger-user'`.
- Editing an existing workflow in the admin panel is refused until you either grant the editor `runAs.allowSystem`, or set the workflow's **Run as** to `author` or `trigger-user` in that save. The validation error on `runAs` says so. Decide which workflows need full access and grant `allowSystem` to the people who maintain them.
- The same holds for the triggers and steps an existing workflow uses: updating one is refused (403) for a user without `allowSystem` while a workflow that runs as `system` uses it, and for anyone but the author while a workflow that runs as its author uses it (see [Triggers and steps of a workflow](#triggers-and-steps-of-a-workflow)).
- A workflow created by your own code with `payload.create` and no `user` runs as `system`, as before. With a `user` (or a `req` that carries one) it now runs as `author`; pass `runAs: 'system'` in `data` to keep full access.
- Custom steps that should honour the setting must pass `getRunAs(req).access` to their Local API calls (see [Custom steps](#custom-steps)). Unchanged handlers keep acting with full access in every mode.
- Under `author` and `trigger-user`, a task handler's `req.user` is the run-as user, not the user who fired the trigger. Under `system` it is unchanged.

The database schema changes:

- **Postgres and SQLite with migrations:** run `payload migrate:create` and apply the result. It adds `run_as` to `workflows` and `version_run_as` to `_workflows_v` (on Postgres with the enum types `enum_workflows_run_as` and `enum__workflows_v_version_run_as`), one `<auth collection>_id` column per auth collection to `workflows_rels` and `_workflows_v_rels` (for `runAsAuthor`), and `run_as` (enum `enum_workflow_runs_run_as`), `run_as_user_relation_to` and `run_as_user_value` to `workflow_runs`. All are nullable and no existing row is changed.
- **Postgres and SQLite in push mode** (development): Payload adds the columns on the next start.
- **MongoDB:** nothing to do.

The author relationship points at the auth collections that are in the config when the plugin runs, plus `admin.user`. List `workflowsPlugin` after any plugin that adds an auth collection whose users should be able to author workflows. Adding or removing an auth collection later changes the `workflows_rels` columns, which needs a migration like any relationship change.

### Starting a workflow from code inside a transaction

`triggerWorkflowById`, `triggerCustomWorkflow`, `retryWorkflowRun` and `runScheduledTriggers` called with a `req` that is part of an open database transaction (Postgres, a MongoDB replica set, SQLite with `transactionOptions`) now start the workflow when that transaction has committed, and return a result with `deferred: true` and a `completion` promise (see [Inside a database transaction](#inside-a-database-transaction)). Before, such a call failed its first step on Postgres and on a MongoDB replica set, and never returned on SQLite. Code that reads `runId`, or the returned run of `retryWorkflowRun`, right after such a call must read it from `completion` instead. Calls without a `req`, with a `req` outside a transaction, or in queue mode behave as before. No schema change.

### Workflows triggered inside a transaction run after the commit

Hosts on Postgres, on a MongoDB replica set, or on SQLite with `transactionOptions`: a workflow triggered from a collection or global hook now starts when the triggering operation's transaction has committed, and not at all when it is rolled back (see [Hooks and database transactions](#hooks-and-database-transactions)). On Postgres such workflows failed at their first step before; on MongoDB with transactions they ran inside the hook, so steps could act on a change that was later rolled back, and a workflow on a `before*` hook ran before the change was written. No schema change.


### The `position` field on workflow steps was removed

Each entry of `workflows.steps` had a hidden `position` field of type `point`, left over from a visual builder that no longer exists. Nothing read it. On Postgres a `point` field is a PostGIS `geometry` column, so the plugin could not create its schema on a server without the PostGIS extension.

The field is gone, which changes the database schema:

- **Postgres and SQLite with migrations:** run `payload migrate:create` and apply the result. It drops the `position` column from `workflows_steps` and `_workflows_v_version_steps`. Stored values are deleted with the column.
- **Postgres and SQLite in push mode** (development): Payload drops the two columns on the next start and asks for confirmation because data is removed.
- **MongoDB:** nothing to do. Values already stored stay in the documents and are ignored.

Payload does not remove the PostGIS extension from a database that already has it. If nothing else in your project uses a `point` field, you can drop it yourself with `DROP EXTENSION postgis`.

## Logging

```bash
PAYLOAD_AUTOMATION_LOG_LEVEL=debug pnpm dev
```

Levels: `silent` | `error` | `warn` (default) | `info` | `debug` | `trace`

## License

MIT
