# Payload Automation

<p align="center">
  <img src="https://raw.githubusercontent.com/xtr-dev/payload-automation/main/.github/assets/logo.svg" width="96" height="96" alt="">
</p>
<p align="center">
  <a href="https://www.npmjs.com/package/@xtr-dev/payload-automation"><img src="https://img.shields.io/npm/v/@xtr-dev/payload-automation" alt="npm version"></a>
  <a href="https://github.com/xtr-dev/payload-automation/actions/workflows/ci.yml"><img src="https://github.com/xtr-dev/payload-automation/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="https://payloadcms.com"><img src="https://img.shields.io/npm/dependency-version/@xtr-dev/payload-automation/peer/payload" alt="Payload peer dependency range"></a>
  <a href="https://github.com/xtr-dev/payload-automation/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/@xtr-dev/payload-automation" alt="License"></a>
  <a href="https://plugins.xtr.dev/automation/"><img src="https://img.shields.io/badge/docs-plugins.xtr.dev-informational" alt="Documentation"></a>
</p>

Workflow automation for [Payload CMS](https://payloadcms.com) 3. A workflow is a list of triggers (a collection or global hook, a cron schedule, a webhook, a call from your code) and a list of steps (send an email, call an HTTP API, create or change a document, or any Payload task you write). Workflows are stored as documents, so people with access to the admin panel can change them without a deploy, and every execution is stored with its inputs, outputs and errors.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-automation/main/.github/assets/screenshots/workflow-edit.png" width="820" alt="The edit form of a workflow in the Payload admin panel: its name, the trigger Post Published, and three steps, of which the second is open and depends on the step write-audit."></p>

It is for projects that would otherwise write a separate hook for each such automation. It is not a visual flow builder (workflows are edited as Payload forms and JSON), it has no loops or branching beyond per-step conditions and dependencies, and it is no replacement for a hook that must change or reject the operation: a workflow cannot do either.

```typescript
import { workflowsPlugin, SendEmailStepTask } from '@xtr-dev/payload-automation/server'

// In the `plugins` of your Payload config: when a user is created, send them an email.
// `welcomeEmail` is the workflow object that the quick start below defines.
workflowsPlugin({
  collectionTriggers: { users: { afterChange: true } },
  steps: [SendEmailStepTask], // the step types workflows may use
  seedWorkflows: [welcomeEmail],
})
```

> **v0.x**: minor versions may contain breaking changes until 1.0. See [UPGRADING.md](https://github.com/xtr-dev/payload-automation/blob/main/UPGRADING.md).

## Live demo

[Kiln](https://kiln.xtr.dev/) is a demo site for a made-up ceramics studio, built on Payload with this plugin and five other xtr-dev plugins. It runs seven workflows: they write paid bookings and shop orders to a studio log, page a technician when a kiln temperature webhook reports 1250 °C or more, mail the admins a report every morning at 07:00 and cancel shop orders left unpaid for 30 minutes. The studio log and a button that starts the digest workflow are on [/showcase#automation](https://kiln.xtr.dev/showcase#automation), and the run history is on [/showcase/automation](https://kiln.xtr.dev/showcase/automation). The workflows are defined in [`src/seed/automation.ts`](https://github.com/xtr-dev/payload-showcase/blob/main/src/seed/automation.ts) and the plugin is configured in [`src/plugins/automation.ts`](https://github.com/xtr-dev/payload-showcase/blob/main/src/plugins/automation.ts).

## Contents

[Live demo](#live-demo) · [Requirements](#requirements) · [Quick start](#quick-start) · [Concepts](#concepts) · [Security](#security) · [Triggers](#triggers) ([hooks](#collection-and-global-hooks), [webhooks](#webhooks), [loops](#workflows-that-start-workflows), [schedules](#schedules), [from code](#from-code), [transactions](#transactions)) · [Expressions](#expressions) · [Steps](#steps) ([built-in](#built-in-step-types), [custom](#custom-step-types), [order and failure](#order-and-failure)) · [Runs and statuses](#runs-and-statuses) · [Function reference](#function-reference) · [Plugin options](#plugin-options) · [Access control and Run As](#access-control-and-run-as) · [Limits and known problems](#limits-and-known-problems) · [When a workflow does not run](#when-a-workflow-does-not-run) · [More documentation](#more-documentation)

## Requirements

- Payload `^3.79.1`, with `react` `^19.0.0` and (for the admin panel) `@payloadcms/ui` `^3.79.1`. The plugin does not depend on Next.js itself.
- Node.js `^22.23.5`, `^24.22.3` or `>=26.13.1`: Node.js 22 from 22.23.5, Node.js 24 from 24.22.3, or 26.13.1 and newer. This is what Payload 3.94 to 3.96 need, and it is stricter than what Payload 3.79.1 to 3.93 need themselves: a project on such a Payload and on Node.js 20 satisfies Payload, and still gets an engines warning from the plugin on install (an error with `engine-strict`).
- The plugin's tests run on Payload 3.96.0 only. Payload 3.79.1 to 3.95 are accepted by the peer range and not tested.
- Any Payload database adapter: MongoDB, Postgres (no extension needed) or SQLite. On a database without transactions a workflow can run for an operation that fails afterwards; see [Transactions](#transactions).
- No environment variables are required.

## Quick start

The result of these steps is a workflow that sends an email when a user is created, and a stored record of it having run. The steps assume your Payload config declares an auth collection with the slug `users` in `collections`. That collection is the example; the plugin works with any collection.

**1. Install:** `pnpm add @xtr-dev/payload-automation` (or the same with npm or yarn).

**2. Add the plugin to your Payload config.**

```typescript
import { buildConfig } from 'payload'
// Server code comes from the /server entry; the package root exports types only.
import { workflowsPlugin, SendEmailStepTask } from '@xtr-dev/payload-automation/server'

export default buildConfig({
  // ... your collections (including `users`), db, secret
  plugins: [
    workflowsPlugin({
      // Collections and hooks that may start workflows. Nothing listens to a hook not listed here.
      collectionTriggers: { users: { afterChange: true } },
      // Step types workflows may use. The built-in ones are not registered unless you pass them.
      steps: [SendEmailStepTask],
      // Keeps fields your config marks `hidden` or gives an `access.read` function out of stored runs
      // and out of reach of expressions. Recommended for new installs, see "Security".
      fieldPolicy: { hiddenFields: true, hideFromExpressions: true },
    }),
  ],
})
```

With the default settings you need no `jobs` configuration and no job runner: steps run inside the request that triggered them. If your config has a `jobs` key of its own (for `autoRun`, say), the plugin adds its tasks to it and keeps your settings; a `tasks` array is not needed.

**3. Create the database tables** (Postgres and SQLite; MongoDB needs nothing). The plugin adds four collections, and four fields on `payload-jobs`, the collection of Payload's job queue. Run `pnpm payload migrate:create automation`, then `pnpm payload migrate`. In development with schema push (the default of the SQL adapters outside production) Payload creates the tables on the next start and you can skip both. Then run `pnpm payload generate:importmap`, because the admin panel loads four components from the plugin, and `pnpm payload generate:types` if you use generated types.

**4. Define a workflow.** Workflows can be built in the admin panel or defined in code. This one is defined in code, in the file of your Payload config or a module it imports, and the `seedWorkflows` option creates it at startup:

```typescript
import type { SeedWorkflow } from '@xtr-dev/payload-automation'

const welcomeEmail: SeedWorkflow = {
  slug: 'welcome-email',
  name: 'Send welcome email',
  triggers: [{
    type: 'collection-hook',
    parameters: { collectionSlug: 'users', hook: 'afterChange' },
    condition: 'trigger.operation = "create"', // afterChange also fires on updates
  }],
  steps: [{
    name: 'Send email',
    slug: 'send-email',
    type: 'send-email', // the slug of SendEmailStepTask
    input: {
      to: '{{trigger.doc.email}}', // the new user's email
      subject: 'Welcome!',
      text: '{{"Thanks for joining, " & trigger.doc.email}}',
    },
  }],
}
```

The strings in `condition` and `input` are [JSONata](https://docs.jsonata.org) expressions, in which `=` compares and `&` joins strings. A step input is evaluated only when the whole string is wrapped in `{{ }}`; a condition is written bare. More in [Expressions](#expressions).

Add the workflow to the options from step 2: `workflowsPlugin({ /* as above */ seedWorkflows: [welcomeEmail] })`. The trigger's collection and hook must be listed in `collectionTriggers`; otherwise seeding fails at startup with `Failed to seed workflow` in the log.

**5. Trigger it and look at the run.** Start the app and create a user (admin panel, REST or `payload.create`). Then open the group **Automation** in the admin panel. **Workflows** lists "Send welcome email", marked read-only because it comes from code. **Workflow Runs** has one row with status **Completed**; open it to see the trigger data (the new user) and, under **Step Results**, the step `send-email` with status `succeeded`, its output, and its input: for a user with the address `ada@example.com`, `{ "to": "ada@example.com", "subject": "Welcome!", "text": "Thanks for joining, ada@example.com" }`.

Without an email adapter Payload logs `Email attempted without being configured` and the step still succeeds; configure [Payload email](https://payloadcms.com/docs/email/overview) to send for real. The call that created the user returned only after the workflow had finished: by default a workflow runs inside the operation that triggers it.

To build the same workflow by hand, create a document in **Automation Triggers** (type Collection Hook, collection `users`, hook After Create/Update, and under **Condition** the expression `trigger.operation = "create"`), one in **Automation Steps** (type `send-email`, and in **Config** the `input` object above as JSON; **Config** is what the seed format calls `input`), and a **Workflow** that selects the trigger and, under **Steps**, the step document with the **Slug** `send-email`. The one difference is whose access it uses: this workflow runs as you, its author, and the seeded one as `system` (see [Security](#security)).

**6. Add a second step.** Workflow steps do not run in list order. They all start together, unless a step lists the slugs of the steps it waits for in `dependencies`. A step that reads another step's output must therefore depend on it. This version of `steps` stores the message id in an example `email-log` collection (one text field, `messageId`) and needs `CreateDocumentStepTask` in the plugin's `steps`:

```typescript
steps: [
  { name: 'Send email', slug: 'send-email', type: 'send-email', input: { /* as in step 4 */ } },
  {
    name: 'Log the email',
    slug: 'log-email',
    type: 'create-document',
    dependencies: ['send-email'], // wait for the step whose output is read below
    input: {
      collectionSlug: 'email-log',
      data: { messageId: '{{steps.`send-email`.output.messageId}}' }, // backticks: the slug has a hyphen
    },
  },
],
```

Without the `dependencies` line, `log-email` starts before `send-email` has an output. The expression then evaluates to nothing, the key `messageId` is left out, and the step creates a log entry without it. Nothing fails: the step is `succeeded` and the run `completed`.

## Concepts

| Term | What it is | Stored in |
|---|---|---|
| **Workflow** | Triggers, a list of workflow steps, and settings (`enabled`, `runAs`, `errorHandling`, `timeout`, `discardRunWhen`). It runs when any one of its triggers fires. The steps run in parallel, not in list order, unless they declare `dependencies` (see [Order and failure](#order-and-failure)). `discardRunWhen` is an expression evaluated when all steps have finished: when it is true, the run is deleted instead of stored as `completed`. A workflow runs only when it is published and `enabled`: a draft (`_status: 'draft'`) never runs, and a published workflow with a newer unpublished draft runs as it was published. A workflow created through the Local API or REST is a draft unless the data has `_status: 'published'`. | `workflows` |
| **Trigger document** | One event to listen for: a `type` (`collection-hook`, `global-hook`, `scheduled`, `webhook`, or `manual` for a start [from code](#from-code)), the fields that type needs, and an optional `condition`. Workflows can share it. | `automation-triggers` |
| **Step type** | A [Payload task](https://payloadcms.com/docs/jobs-queue/tasks) passed in the `steps` option, identified by its slug (`send-email`). | your config |
| **Step document** | A reusable, configured step: a `name`, a step type and `config`, the input for the task. Workflows can share it. | `automation-steps` |
| **Workflow step** | One entry of a workflow's `steps` list: a reference to a step document plus what is specific to this workflow, namely a `slug` (unique in the workflow), and optionally `stepName`, `inputOverrides`, `condition` and `dependencies`. | inside the workflow |
| **Run** | One execution of a workflow: its trigger data, a result per workflow step, logs and a status. | `workflow-runs` |
| **Job** | A document in Payload's job queue. The plugin runs every attempt of a workflow step as one job, which it queues and executes itself right away. Payload deletes completed jobs by default. | `payload-jobs` |

**Input of a workflow step.** The input is `{ ...config, ...inputOverrides }`: a top-level key in the workflow step's `inputOverrides` replaces the same key of the step document's `config` as a whole (nested objects are not merged). The result is then searched for [expressions](#expressions) and handed to the task.

**Two ways to write a workflow.** In the admin panel you create the workflow and its trigger and step documents yourself. A `seedWorkflows` entry, as in the quick start, describes all of them in one object: each entry of `triggers` (`type`, `parameters`, `condition`) becomes a trigger document, and each entry of `steps` (`name`, `slug`, `type`, `input`, `condition`, `dependencies`) becomes a step document, which gets `input` as its `config`, plus a workflow step, which gets the same `input` as its `inputOverrides`. Workflows created this way are read-only in the admin panel and the API, and are updated at startup when the code changes. The full format is in [SEEDING_WORKFLOWS.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/SEEDING_WORKFLOWS.md).

**Duplicating a workflow.** **Duplicate** in the admin panel makes a workflow that shares nothing with the original, and so do `POST /api/workflows/:id/duplicate`, GraphQL and `payload.duplicate`. Every step document and trigger document the original uses is copied, with ` (copy)` after its name, and the new workflow uses the copies. That is how you change a read-only workflow: duplicate it and edit the copy and its steps.

- The copy is disabled (`enabled: false`), so an event the original listens to does not run both. Enable the copy when it is ready. A copy made in the admin panel is also a draft, which has to be published before it runs.
- A copied webhook trigger gets a path of its own, the original's followed by `-copy-` and six random characters, and no secret. It answers `401` until you set a secret on it.
- A copied scheduled trigger counts from the moment of the copy: occurrences before it do not fire.
- The copy runs with the access of the user who made it, unless the original runs as the trigger user. See [run-as.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/run-as.md#which-mode-a-workflow-gets).
- You need permission to read the original's steps and triggers and to create steps and triggers. Without it the duplicate is refused with status 403 and nothing is created.
- Deleting a workflow, a copy or any other, leaves its step and trigger documents in place. Delete those yourself when no workflow uses them.

**Where steps run** is the plugin option `execution.mode`. With `'inline'` (the default) they run inside the hook or call that fired the trigger, which waits for them. With `'queue'` the trigger only stores a run with status `pending` and one extra job (`automation-workflow-run`); the steps run when your own Payload job runner processes that job, so nothing runs until you have one.

## Security

A workflow acts on your data and stores what it saw. Decide these before production:

- **What a run stores, and who reads it.** A run holds the trigger data (for a hook: the document as the Local API reads it, including fields with `hidden: true` or `access.read`), every step's input after expressions were evaluated (with `[redacted]` in place of [credentials](https://github.com/xtr-dev/payload-automation/blob/main/docs/http-request-step.md#credentials-in-stored-runs)), every step's output (HTTP response bodies, documents) and logs. Only Payload's auth secrets (`hash`, `salt`, `password`, reset and verification tokens, API keys) are always removed. With the plugin option `stripUserData: true` the stored trigger data has no user objects, and the run's `triggeredBy` field holds `<collection>:<id>` instead of the user's email address. By default the four automation collections can be read and written by every user who can log in to the admin panel; change that with the [`access` option](#access-control-and-run-as).
- **`fieldPolicy`** limits what is stored and what expressions can read. `hiddenFields: true` keeps every field your config marks `hidden` or gives an `access.read` function out of what is stored. `hideFromExpressions: true` also removes those fields, and the fields of a denylist, from what conditions and step inputs can read. Add `collections: { <slug>: { allow: [...] } }` to show workflows only the listed fields of a collection, or `{ deny: [...] }` to remove some. `hiddenFields` and `hideFromExpressions` are off by default, and a denylist without `hideFromExpressions` can still be read by expressions. The policy does not cover the output of the HTTP step and of custom steps, or data passed in from code and webhooks. Details: [field-policy.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/field-policy.md).
- **Whose access the steps use.** A workflow built in the admin panel runs as its *author*, the user who last saved it: the built-in document steps apply that user's access control. A workflow from `seedWorkflows` runs as `system`, with full access. Trigger and step documents can be shared between workflows, so updating one through the admin panel, REST or GraphQL is refused with a 403 when a workflow that uses it runs as another author, or as `system` while you lack the `runAs.allowSystem` permission. Another user can therefore not change what your workflow does with your access; they have to save the workflow, which makes them its author. Deleting such a document is not refused. See [Run As](#access-control-and-run-as).
- **Custom step types act with full access**, whatever the workflow's Run as setting, unless their handler passes `getRunAs(req).access` to its Local API calls ([example](#custom-step-types)).
- **Credentials for HTTP steps** are typed into a step document's `config` or a workflow step's `inputOverrides` and stored there as plain JSON, readable by everyone who may read `automation-steps` and `workflows`. Runs and jobs store `[redacted]` in place of `authentication.token`, `authentication.password`, `authentication.headerValue`, credential headers and the password in a URL; a secret in a query string or request body is stored as it is ([what is and is not redacted](https://github.com/xtr-dev/payload-automation/blob/main/docs/http-request-step.md#credentials-in-stored-runs)). Expressions cannot read secrets from the environment: `$env()` only returns variables whose name starts with `PUBLIC_`. To keep a secret out of the database, write a custom step type that reads `process.env` in its handler.
- **Which addresses HTTP steps may call.** Everyone who may write a workflow chooses URLs your server requests. The HTTP step refuses loopback, private, link-local (cloud metadata) and other non-public addresses, for the URL, for what its host name resolves to, and for every redirect. Allow the internal services your workflows need with `httpStep: { allowInternalAddresses: ['10.20.0.0/16', 'billing.internal'] }`. [What the check covers and what it does not](https://github.com/xtr-dev/payload-automation/blob/main/docs/http-request-step.md#internal-addresses-are-blocked).

## Triggers

### Collection and global hooks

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

### Webhooks

A trigger document of type **Webhook** has a path and a secret. The plugin serves `POST /api/automation/webhooks/<path>`; the secret goes in an `X-Webhook-Secret` header or an `Authorization: Bearer` header. For an example trigger with the path `order-paid`, whose secret is in the shell variable `SECRET`:

```bash
curl -X POST https://your-app.example/api/automation/webhooks/order-paid \
  -H "X-Webhook-Secret: $SECRET" -H "Content-Type: application/json" -d '{"orderId": "abc-123"}'
# 200 {"webhookPath":"order-paid","workflows":[{"status":"triggered","workflowId":"3","workflowName":"..."}]}
```

- Responses: `404` for a path no trigger has, `401` without a valid secret, `200` with one entry per enabled, published workflow (`triggered`, `skipped` when the trigger's condition is false, or `failed` with an `error`). With inline execution the response is sent after all steps have finished.
- Expressions see the JSON body as `trigger.body` (`trigger.doc` holds the same value) and the query string as `trigger.query`. Request headers are not available.
- Only a SHA-256 hash of the secret is stored. It is never shown again; enter a new one to rotate it. The admin panel masks the secret while you type it. Use a long random value (`openssl rand -hex 32`). In `seedWorkflows`, the secret is `parameters.webhookSecret` and the path `parameters.webhookPath`.

### Workflows that start workflows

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

### Schedules

A trigger document of type **Scheduled (Cron)** has a cron expression and an optional timezone. **Nothing fires unless your app runs Payload's job queue with scheduling**: `jobs.autoRun` on a long-running server (in Next.js also `getPayload({ config, cron: true })` at startup), or an external cron that calls Payload's job endpoint. A trigger fires at most once per occurrence, occurrences missed during downtime fire once in total, and precision is one minute by default. Setup and firing rules: [scheduled-triggers.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/scheduled-triggers.md).

### From code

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

The third argument must be the `type` of one of the workflow's trigger documents, normally `'manual'`; with any other value the call throws. Despite its name, `triggerCustomWorkflow` cannot define trigger types of your own; the five types are fixed. It starts every enabled workflow with a manual trigger (at most 100). Both functions evaluate the trigger document's `condition`, as a hook does, against `trigger.data` (the data you pass), `trigger.type` and `trigger.triggeredAt`; `triggerCustomWorkflow` adds `trigger.user`. A workflow whose condition is false is not started: no run is stored, and its result has `status: 'skipped'`. When a workflow has several trigger documents of that type, it starts if one of them has no condition or a true one.

| Result `status` | Situation | Meaning |
|---|---|---|
| `'triggered'` | `execution.mode: 'inline'` | The run has finished without failing: it is `completed` (also when a step failed under `errorHandling: 'continue'`) or was discarded |
| `'triggered'` | `execution.mode: 'queue'` | A `pending` run and its job are stored. No step has run |
| `'triggered'` | Inline, called with a `req` inside an open database transaction | The workflow was accepted and starts after the commit. The result has `deferred: true`, an empty `runId` and a `completion` promise |
| `'skipped'` | Any | Nothing was started or stored; `runId` is an empty string. `reason` says why: `'draft'` when the workflow is not published, `'condition'` when the trigger's `condition` was false for this call or could not be evaluated, `'loop-self'` or `'loop-depth'` when the call came from a step and the [loop guard](#workflows-that-start-workflows) refused it |
| `'failed'` | Any | A run was created and ended as `failed`; `error` and `runId` say which |

Arguments and errors are in the [function reference](#function-reference).

### Transactions

On a database with transactions (Postgres, a MongoDB replica set, SQLite with `transactionOptions`) a workflow triggered inside a transaction starts after the commit and not at all after a rollback. Without transactions the workflow runs inside the hook, so it has already run when the operation fails afterwards, and a run that fails halfway leaves its earlier writes in place. The plugin logs one warning at startup when the database has no transactions (silence it with `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true`).

A request can carry a transaction that has already ended, for example a `req` kept from an earlier operation and passed to a later one. Nothing starts for such a request: a hook logs a warning, and the functions throw or return a failed result. Details: [transactions.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/transactions.md).

## Expressions

Step inputs and conditions use [JSONata](https://docs.jsonata.org), a query language for JSON.

- **In a step input** (`config`, `inputOverrides`, or `input` in `seedWorkflows`), a string is evaluated only when the **whole** string is wrapped in `{{ }}`. Anything else is passed through as written. Objects and arrays are searched value by value.
- **A condition** (on a trigger document, on a workflow step, and `discardRunWhen`) is a bare expression without `{{ }}`. A trigger whose condition is false does not start the workflow, whichever way the trigger fires (a start [from code](#from-code) reports it as `skipped`); a workflow step whose condition is false is recorded as `skipped`.

```typescript
// Input of a step in a workflow triggered by a hook on an example `orders` collection
// whose documents have an `items` array with a `price` per item:
{
  subject: '{{"Order " & trigger.doc.id & " confirmed"}}', // build strings inside one expression
  note: 'Order {{trigger.doc.id}} confirmed',              // not evaluated: sent as written
  total: '{{$sum(trigger.doc.items.price)}}',
}
```

| Path | Value |
|---|---|
| `trigger.type` | `'collection'` or `'global'` for hook triggers (the trigger document's type is `collection-hook` / `global-hook`), `'webhook'`, `'scheduled'`, and for a call from code the type you passed (`'manual'`) |
| `trigger.doc`, `trigger.previousDoc`, `trigger.operation`, `trigger.data` | Hook arguments, as Payload passes them to the hook. From code, `trigger.data` is the data you passed |
| `trigger.collection` / `trigger.global` | Slug of the collection or global of a hook trigger |
| `trigger.req` | `{ user, locale, fallbackLocale }` of a hook's request; the rest of the request is not exposed |
| `trigger.body`, `trigger.query` | Webhook body and query parameters |
| `trigger.scheduledAt`, `trigger.firedAt`, `trigger.previousFiredAt`, `trigger.schedule`, `trigger.timezone` | Scheduled triggers |
| `trigger.firedTrigger` | The trigger document that fired (hook, webhook and scheduled triggers) |
| `steps.<slug>.output`, `steps.<slug>.state`, `steps.<slug>.error` | Output, state and error of an earlier workflow step, by its `slug`. `state` has the values of a step's [status](#runs-and-statuses) |

A slug with a hyphen must be quoted with backticks, because JSONata reads `-` as minus: `` {{steps.`send-email`.output.messageId}} ``. A step is also available under its step name when that does not collide with a slug; quote a name with spaces the same way. Besides JSONata's own functions, expressions can call `$now()` (ISO time), `$timestamp()` (milliseconds), `$uuid()`, `$default(value, fallback)`, `$coalesce(a, b, ...)`, `$json(string)`, `$stringify(value)`, `$keys(obj)`, `$values(obj)`, `$has(obj, key)`, `$id(value)` for [relationship fields](#relationship-fields), and `$env(name)`, which returns an environment variable only when its name starts with `PUBLIC_`.

### Relationship fields

Payload gives a relationship or upload field as an ID or as the related document, depending on the `depth` of the operation that produced the document: a save at depth 0 gives `trigger.doc.author` as `7`, the same save at the default depth of 2 gives `{ id: 7, name: … }`. `$id(value)` returns the ID in both cases, so the expression does not have to test which one it got.

```typescript
{
  authorId: '{{$id(trigger.doc.author)}}',        // 7 from 7 and from { id: 7, name: … }
  ownerId: '{{$id(trigger.doc.owner)}}',          // 7 from { relationTo: 'users', value: 7 } and from a populated value
  ownerCollection: '{{trigger.doc.owner.relationTo}}',
  tagIds: '{{$id(trigger.doc.tags)}}',            // a hasMany field gives a list of IDs
  productIds: '{{[trigger.doc.items.$id(product)]}}', // a relationship in each row of an array field
}
```

The ID keeps its type: a number on Postgres and SQLite, a string on MongoDB. An empty relationship gives `null`, or nothing when the field is missing. A value that is neither an ID nor a document, such as an object without an `id`, fails the expression.

The `id` input of the `read-document`, `update-document` and `delete-document` steps takes a relationship value as it is, so `id: '{{trigger.doc.author}}'` needs no `$id`. Neither does a relationship field in the `data` of `create-document` and `update-document`, because Payload accepts a document where it expects an ID. Use `$id` where the ID goes anywhere else: a `where` query, a URL, a comparison in a condition.

`trigger.doc` of an `afterChange`, `afterRead` or `afterDelete` hook follows the `depth` of the operation in this way. `trigger.previousDoc` and `trigger.data` have IDs at any depth.

**When an expression fails.** An expression is stopped after 5 seconds. A condition that fails or times out counts as false. A step input expression that does not parse, fails or times out fails its step before the step's task runs: the step is recorded as `failed` with an error that names the input (`The expression in input "body.id" could not be evaluated: …`), the step's retry policy does not apply, and the workflow's `errorHandling` decides what happens to the run. One that evaluates to nothing is not a failure and leaves the key out. To pass text that starts with `{{` and ends with `}}` to a step as written, make it a JSONata string: `{{"{{name}} and {{site}}"}}`.

## Steps

### Built-in step types

Pass the ones you use in `steps`. All are exported from `@xtr-dev/payload-automation/server`.

| Step type (export) | Input | Output | Fails when |
|---|---|---|---|
| `http-request-step` (`HttpRequestStepTask`) | `url`, `method` (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`; default `GET`), `headers`, `body` (sent with POST, PUT and PATCH; an object is sent as JSON), `timeout` (ms, default 30000), `authentication` (`{ type: 'bearer', token }`, `{ type: 'basic', username, password }` or `{ type: 'apikey', headerName, headerValue }`), `failOnErrorStatus` (default `true`), `retries` (0 to 5), `retryDelay` (ms, default 1000) | `status`, `statusText`, `headers` (names in lower case), `body` (the response text), `data` (the parsed body when the response is JSON, else `null`), `duration` | The URL is missing or invalid, the address is [internal and not allowed](#security), the request cannot be made or times out, or **the response status is 4xx or 5xx**. With `failOnErrorStatus: false` a response never fails the step: test `steps.<slug>.output.status` in a condition |
| `create-document` (`CreateDocumentStepTask`) | `collectionSlug`, `data`, `draft`, `locale` | `id`, `doc` | Input is missing, or Payload refuses (validation, access) |
| `read-document` (`ReadDocumentStepTask`) | `collectionSlug`, and `id` or `where`; `limit` (default 10), `sort`, `locale`, `depth` | `docs` (always a list), `doc` (the document with that `id`, or the first match, or `null`), `totalDocs` | `collectionSlug` is missing, the `id` does not exist, [is empty or is not an ID](#when-the-id-input-is-empty), or access is denied. No match for `where` is not a failure |
| `update-document` (`UpdateDocumentStepTask`) | `collectionSlug`, `id`, `data`, `draft`, `locale` | `id`, `doc` | Input is missing, the `id` [is empty or is not an ID](#when-the-id-input-is-empty), or Payload refuses |
| `delete-document` (`DeleteDocumentStepTask`) | `collectionSlug`, and `id` or `where` (at most 1000 matches) | `deletedCount`, `doc` (the deleted document; a list with `where`) | Neither `id` nor `where` is given, the `id` [is empty or is not an ID](#when-the-id-input-is-empty), or Payload refuses |
| `send-email` (`SendEmailStepTask`) | `to`, `subject`, `text` or `html`, `from`, `cc`, `bcc` (lists) | `messageId`, `response` | `to`, `subject` or the content is missing, or Payload's email adapter throws |

Only `http-request-step` has the `-step` suffix. A failed HTTP step's `error` is the reason: `HTTP 503 Service Unavailable`, `Request timeout after 30000ms`, `Network error: connect ECONNREFUSED …`, `Request refused: …`. Its `retries` re-send the request inside one attempt of the step: after network errors and timeouts, and after 408, 429 and 5xx responses unless `failOnErrorStatus` is `false`. Details: [http-request-step.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/http-request-step.md).

#### When the `id` input is empty

The `id` of `read-document`, `update-document` and `delete-document` is an ID, a document, or a [relationship value](#relationship-fields). When a step has an `id` and its expression evaluates to nothing, for example `{{trigger.doc.author}}` on a document without an author, the step fails with `Input "id" is empty: its expression evaluated to no value, so there is no document to act on`. It does not fall back to `where`. A value that holds no ID, such as a list or an object without an `id`, fails the step with a message that says what it got: `Input "id" is not a document ID: got an object without an "id". Pass an ID, a document or a relationship value`. Both failures happen before the step's task runs, so the step's retry policy does not apply.

To read or delete by `where`, leave `id` out of the step.

### Custom step types

Any Payload `TaskConfig` is a step type. This example posts to Slack, an external service chosen for illustration; it reads its token from an environment variable `SLACK_TOKEN` that you would set:

```typescript
import type { TaskConfig } from 'payload'

export const SlackMessageStep: TaskConfig<'slack-message'> = {
  slug: 'slack-message',
  inputSchema: [{ name: 'channel', type: 'text', required: true }, { name: 'message', type: 'textarea', required: true }],
  outputSchema: [{ name: 'messageId', type: 'text' }],
  handler: async ({ input }) => {
    const response = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.SLACK_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: input.channel, text: input.message }),
    })
    const data = await response.json()
    // Report a failure by returning it (or by throwing an Error).
    if (!data.ok) return { state: 'failed', errorMessage: `Slack refused the message: ${data.error}` }
    return { state: 'succeeded', output: { messageId: data.ts } }
  },
}
```

Pass it as `workflowsPlugin({ steps: [SlackMessageStep] })`. The plugin registers it in `jobs.tasks`; do not add it there yourself. A step fails when its handler throws or returns `{ state: 'failed', errorMessage }`; the message becomes the step's `error`. A handler that reads or writes documents acts with full access, whatever the workflow's Run as setting, unless it spreads the `access` that `getRunAs` returns into its Local API calls. This handler reads an example `orders` collection with the access the workflow runs as:

```typescript
import { getRunAs } from '@xtr-dev/payload-automation/server'

handler: async ({ req }) => {
  const { access } = getRunAs(req) // { overrideAccess, user, req }
  const { docs } = await req.payload.find({ collection: 'orders', ...access })
  return { state: 'succeeded', output: { docs } }
},
```

`access` also carries the step's `req`. Pass that request to every Local API call a handler makes, with `...access` or as `req`: it is how the plugin knows that an operation was made by a step, which the [loop guard](#workflows-that-start-workflows) depends on.

### Order and failure

Workflow steps without `dependencies` run in parallel, whatever their position in the list. `dependencies` lists the slugs of the workflow steps a step waits for; it starts when all of them are done. Slugs must be unique within a workflow and are compared exactly, and a dependency on an unknown slug or a cycle fails the run.

When a step fails, the workflow's `errorHandling` decides: `stop` (default) fails the run; `continue` runs the steps that do not depend on the failed one, records its dependents as `skipped`, and ends the run as `completed`; `retry` first retries every failing step (by default 3 times, 1 s apart) and then fails the run.

Under `continue`, a dependent step with a `condition` of its own is not skipped: its condition decides whether it runs. That is what lets a step with the condition `steps.<slug>.state = "failed"` handle the failure of the step it depends on. It also means that a dependent step whose condition is about something else, such as `trigger.doc.total > 100`, runs after its dependency failed, without that step's output. Add `and steps.<slug>.state = "succeeded"` to such a condition.

A step document can carry its own retry settings (`retryOnFailure`, `maxRetries`, `retryDelay`), and a workflow's `timeout` (default 300000 ms) limits the whole run. All rules: [retries-and-timeout.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/retries-and-timeout.md).

## Runs and statuses

Every execution is a document in `workflow-runs` (admin panel: **Automation > Workflow Runs**) with `triggerData`, `stepResults`, `context` (the trigger data and step outputs that expressions read), `logs`, `error` and a status. The plugin never deletes runs, except those for which a workflow's [`discardRunWhen`](#concepts) expression is true.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-automation/main/.github/assets/screenshots/workflow-runs-list.png" width="820" alt="The Workflow Runs list in the admin panel: nine runs with their workflow, a Completed or Failed status, the trigger that fired, start time and duration."></p>

| Status | Of a run | Of a step (an entry of `stepResults`) |
|---|---|---|
| `pending` | Queue mode: stored, waiting for your job runner, or paused until a step's retry is due | Not started, or waiting for a retry |
| `running` | Steps are executing | Executing |
| `completed` | Every step succeeded or was skipped, or steps failed under `errorHandling: 'continue'` | |
| `succeeded` | | The task returned an output |
| `failed` | A step failed under `stop` or `retry`, the run timed out, or it could not start (for example its run-as user no longer exists). `error` has the reason | The last attempt failed; `error` has the message |
| `cancelled` | Your code called [`cancelWorkflowRun`](https://github.com/xtr-dev/payload-automation/blob/main/docs/runs.md#cancelling-a-run) before the run had finished | |
| `skipped` | | Its condition was false, a step it depends on failed under `errorHandling: 'continue'` and the step has no condition of its own, or the run was cancelled before the step started |

The stored field is called `status` in both places. Expressions read a step's status as `steps.<slug>.state`, and a task handler returns it as `state`: the same values under another name.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-automation/main/.github/assets/screenshots/workflow-run-step-result.png" width="820" alt="One step result of a stored run: status Succeeded, start and completion time, duration, the input the step received and the document it returned as output."></p>

Reading a step result, discarding runs with `discardRunWhen`, `cancelWorkflowRun` (stop a run that has not finished) and `retryWorkflowRun` (start a new run from a stored one): [runs.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/runs.md).

## Function reference

All from `@xtr-dev/payload-automation/server`. `payload` is the Payload instance; `req` is an optional `PayloadRequest`.

| Function | Returns | Throws |
|---|---|---|
| `workflowsPlugin(options)` | A Payload plugin | When the config is built: a `fieldPolicy` that contradicts itself (a rule with both `allow` and `deny`), or an `httpStep.allowInternalAddresses` entry that is not an address, a range or a host name |
| `triggerWorkflowById(payload, workflowId, triggerType, data?, req?)`. `triggerType` is the `type` of one of the workflow's trigger documents, normally `'manual'` | `Promise<TriggerResult>`: `{ status: 'triggered' \| 'skipped' \| 'failed', runId, workflowId, workflowName, reason?, error?, discarded?, deferred?, completion? }` | Before a run exists: the workflow is not found, has no trigger of that type, or is disabled; the run cannot be created; `req` carries an ended transaction. A failing step does not throw |
| `triggerCustomWorkflow(payload, { data?, req?, user?, slug? })`. `slug` is the trigger type to match: one of the five types, default `'manual'`; any other value matches no workflow. `user` (`{ id?, email? }`) is recorded on the run as who triggered it and, when no `req` is passed, is the user a `trigger-user` workflow acts as (an id in the collection `users`) | `Promise<TriggerResult[]>`, one per enabled workflow with such a trigger; `[]` when none matched. A draft workflow, and one whose trigger condition is false, has `status: 'skipped'`, a `reason` and an empty `runId`; one that could not start has `status: 'failed'` and an empty `runId` | Only when the workflows cannot be looked up |
| `retryWorkflowRun(payload, runId, { resumeFromFailedStep?, req? })` | `Promise` of the new `workflow-runs` document | The run is not found, is `pending` or `running`, or its workflow is gone or is a draft; `req` carries an ended transaction. A failing step does not throw |
| `cancelWorkflowRun(payload, runId, { req? })` | `Promise<CancelWorkflowRunResult>`: `{ status: 'cancelled' \| 'already-cancelled' \| 'finished' \| 'not-found', runId, previousStatus? }` | Only when the database fails. A run that is finished, cancelled or unknown is reported in `status` |
| `runScheduledTriggers(payload, { now?, req? })`. Fires the scheduled triggers that are due at `now` (default: the current time). The plugin's own job calls it; call it yourself from your own timer when you set `scheduledTriggers: false` | `Promise<ScheduledTriggerResult[]>`: `{ status: 'triggered' \| 'skipped' \| 'failed', triggerId, workflowId, runId?, error? }` | When the trigger documents cannot be read |
| `findStepResult(stepResults, slug, stepName?)` | The matching entry of a run's `stepResults`, or `undefined` | Never |
| `getRunAs(req)`, in a task handler | `{ access, mode, user }`; spread `access` into Local API calls | Never |
| `applyFieldPolicy(payload, { collection } \| { global }, value)`, for a custom step that returns documents | A copy of the document or list of documents with the field policy applied | |

With a `req` inside an open transaction, `triggerWorkflowById`, `triggerCustomWorkflow`, `retryWorkflowRun` and `runScheduledTriggers` return a deferred result instead; the shapes differ per function and are listed in [transactions.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/transactions.md#calls-from-code-inside-a-transaction). `cancelWorkflowRun` writes the status in that transaction and returns its normal result.

Also exported: the six step tasks and their handlers (`httpStepHandler`, `createDocumentHandler`, …), the task slugs `WORKFLOW_RUN_TASK_SLUG` and `SCHEDULED_TRIGGERS_TASK_SLUG`, and `WorkflowExecutor`, the class the functions above use (`new WorkflowExecutor(payload, logger).execute(workflow, context, req)` resolves to the run id and throws when the run fails). `@xtr-dev/payload-automation/client` holds the three admin components the plugin's collections reference; you do not import them. Types (`WorkflowsPluginConfig`, `SeedWorkflow`, `TriggerResult`, `StepResult`, …) come from the package root.

## Plugin options

| Option | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | `boolean` | `true` | `false` returns the Payload config unchanged: no collections, hooks or tasks |
| `collectionTriggers` | `{ [slug]: true \| { [hook]: true } }` | none | Collections and hooks that can fire triggers, see [hooks](#collection-and-global-hooks) |
| `globalTriggers` | same | none | The same for globals |
| `steps` | `TaskConfig[]` | none | Step types available to workflows |
| `seedWorkflows` | `SeedWorkflow[]` | none | Read-only workflows created and updated at startup |
| `execution.mode` | `'inline' \| 'queue'` | `'inline'` | Where steps run, see [Concepts](#concepts) |
| `execution.queue` | `string` | `'default'` | Queue mode: the Payload queue for run jobs |
| `execution.maxInProcessRetryDelay` | `number` (ms) | `5000` | Queue mode: a longer retry delay pauses the run instead of blocking the runner |
| `loopGuard.allowSelfTrigger` | `boolean` | `false` | Let a step's operation start the workflow the step belongs to, see [Workflows that start workflows](#workflows-that-start-workflows) |
| `loopGuard.maxDepth` | `number` | `5` | How many levels deep workflows may start workflows; `0` removes the limit |
| `scheduledTriggers` | `false \| { tick?, queue? }` | `{ tick: '* * * * *', queue: 'default' }` | How often, and on which queue, due scheduled triggers are looked for. `false` registers no task |
| `fieldPolicy` | `{ collections?, globals?, hiddenFields?, hideFromExpressions? }` | none | Fields kept out of runs and expressions, see [Security](#security) |
| `stripUserData` | `boolean` | `false` | Leave user objects out of stored runs and store the run's `triggeredBy` field as `<collection>:<id>` instead of the user's email address |
| `access` | per collection slug, a partial Payload `access` object | admin users | See [Access control](#access-control-and-run-as) |
| `runAs.allowSystem` | `({ req }) => boolean \| Promise<boolean>` | nobody | Who may save a workflow that runs as `system` through the admin panel, REST or GraphQL |
| `triggerCacheTTL` | `number` (ms) | `60000` | How long the list of hook triggers is cached; `0` queries on every hook call |
| `httpStep.allowInternalAddresses` | `boolean \| string[]` | `false` | Internal addresses the HTTP step may call: IP addresses, CIDR ranges and host names, or `true` for all. See [Security](#security) |
| `debug` | `boolean` | `false` | Log each step's job and its result at info level. The lines are written only when `PAYLOAD_AUTOMATION_LOG_LEVEL` is `info`, `debug` or `trace` |
| `redactFields` | `{ collections?, globals?, hiddenFields?, hideFromExpressions? }` | none | Denylist-only alias of `fieldPolicy`; see [UPGRADING.md](https://github.com/xtr-dev/payload-automation/blob/main/UPGRADING.md#fieldpolicy-replaces-redactfields) |

The plugin's own log lines follow the environment variable `PAYLOAD_AUTOMATION_LOG_LEVEL`: `silent`, `fatal`, `error`, `warn` (default), `info`, `debug` or `trace`. The level of Payload's own logger does not change them, and any other value counts as `warn`. Lines a step's task handler writes itself, such as those of the HTTP step, follow Payload's logger.

## Access control and Run As

**Who may use the automation collections.** By default every operation on `workflows`, `automation-triggers`, `automation-steps` and `workflow-runs`, reads included, requires a user who can access the admin panel: a user of the `admin.user` collection who passes that collection's `access.admin`, if it has one. Users of other auth collections are refused. Override an operation per collection with the `access` option, for example `access: { 'workflow-runs': { read: ({ req }) => Boolean(req.user) } }` to let every logged-in user read runs; operations you leave out keep the default. Read-only (seeded) workflows, and the trigger and step documents they use, cannot be updated or deleted through the API, whatever the override. A trigger or step document that any workflow still uses cannot be deleted either: the delete is refused with status 409 and the names of those workflows, until the document is taken out of them (an unpublished draft of a workflow counts, its older versions do not). In a bulk delete only the used documents are refused. Code that calls the Local API without access control (`overrideAccess: true`, its default) is not held up by either rule.

**Whose access the steps act with** is the workflow's **Run as** field (`runAs`):

| `runAs` | The steps act as | Default for | Notes |
|---|---|---|---|
| `author` | The user who last saved the workflow | Workflows created in the admin panel, REST or GraphQL | Saving a workflow makes you its author. For hook triggers the document that fired the hook (`trigger.doc`, and the other documents in the trigger data) is reduced to what the author may read, which costs a user lookup and access checks on every event |
| `trigger-user` | The user whose request fired the trigger; public access when nobody was logged in | | Not available with scheduled and webhook triggers |
| `system` | Nobody: full access | Workflows from `seedWorkflows` or created by code without a user | Nobody may choose it in the admin panel until you grant it with `runAs.allowSystem` |

The setting applies to the four document step types. `http-request-step`, `send-email` and custom step types that do not call `getRunAs` are not limited by it. Rules for authors, trigger and step documents shared between workflows, queued runs and custom steps: [run-as.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/run-as.md).

## Limits and known problems

- **Values under keys named like auth secrets only reach a step from its own configuration.** The keys are `password`, `hash`, `salt`, `apiKey`, `apiKeyIndex`, `resetPasswordToken`, `resetPasswordExpiration` and `_verificationToken`. A value you write under such a key in a step's configuration (`authentication.password` on the HTTP step, `data.password` on `create-document`) reaches the step's handler, also when the value is an expression; the run, the step's job in `payload-jobs` and `steps.<slug>.input` in later steps show `[redacted]` instead. Inside a value that an expression returns (`{{trigger.previousDoc}}`), these keys are removed at any depth before the step gets it. Two exceptions: a task whose `handler` is a module path string, or one added to `jobs.tasks` after this plugin, gets its input without these keys; and a `data` value written as a JSON string is stored as written.
- **The loop guard follows the request.** A custom step that calls the Local API without its `req`, and an HTTP step that calls back into your own application, start workflows that the [loop guard](#workflows-that-start-workflows) cannot connect to the run they came from. One hook event starts at most 100 workflows.
- **Order of plugins.** A collection named in `collectionTriggers` must exist when the plugin runs, so a collection added by another plugin needs that plugin listed first (Payload's implicit `users` collection does not count: declare it). The same holds for auth collections whose users author workflows.
- **Step types the plugin cannot wrap.** The plugin wraps the handler of every task that is in `jobs.tasks` when it runs. It cannot wrap a task that a plugin listed later adds to `jobs.tasks`, or one whose `handler` is a module path string. Such a step type returns its output to the workflow only with `jobs.deleteJobOnComplete: false`. It always runs as `system`. Its output is logged on the job before the field policy is applied.
- **A trigger or step document in use can still be deleted by trusted code.** The refusal described under [Access control](#access-control-and-run-as) applies where access control applies. A Local API call with the default `overrideAccess: true` deletes the document; the workflow then no longer fires (a deleted trigger) or fails when it starts (a deleted step).
- **Scheduled triggers fire at most once**: a crash between claiming an occurrence and running it skips that occurrence.
- **A running step cannot be interrupted**: after a workflow timeout its HTTP request or write still finishes, and only the result is discarded.
- **No retention**: runs accumulate in `workflow-runs`, and with `jobs.deleteJobOnComplete: false` jobs in `payload-jobs`. Delete old ones yourself.
- **No button in the admin panel** starts or retries a workflow; use the functions under [From code](#from-code).

## When a workflow does not run

Check, in this order:

1. The collection and hook are in `collectionTriggers` / `globalTriggers`.
2. The workflow is published, its `enabled` box is on, and the trigger document is selected on it. A draft never runs; the plugin warns at startup about enabled workflows that are drafts.
3. The trigger's condition is true. One that fails to evaluate counts as false.
4. The change was not made by a step of the same workflow, or more than `loopGuard.maxDepth` workflows deep. The log then says `Workflow not started: …` or `Workflow "<name>" not started: …`, see [Workflows that start workflows](#workflows-that-start-workflows).
5. The trigger document was not just changed by another server process. The cache lasts `triggerCacheTTL`.
6. For a scheduled trigger, a job runner with scheduling is running, and for queue mode any job runner.
7. The log does not say `Workflow not started: the database transaction … has already ended` (see [Transactions](#transactions)).

`PAYLOAD_AUTOMATION_LOG_LEVEL=debug` shows which hooks fire and which triggers match.

## More documentation

These files are in the repository, not in the npm package: [UPGRADING.md](https://github.com/xtr-dev/payload-automation/blob/main/UPGRADING.md) (what changes between versions, with migrations), [CHANGELOG.md](https://github.com/xtr-dev/payload-automation/blob/main/CHANGELOG.md), and under `docs/`: [SEEDING_WORKFLOWS.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/SEEDING_WORKFLOWS.md), [field-policy.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/field-policy.md), [run-as.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/run-as.md), [transactions.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/transactions.md), [scheduled-triggers.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/scheduled-triggers.md), [retries-and-timeout.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/retries-and-timeout.md), [http-request-step.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/http-request-step.md), [runs.md](https://github.com/xtr-dev/payload-automation/blob/main/docs/runs.md). Commands and architecture notes for contributors are in [CLAUDE.md](https://github.com/xtr-dev/payload-automation/blob/main/CLAUDE.md).

## License

MIT
