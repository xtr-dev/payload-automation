# Upgrading `@xtr-dev/payload-automation`

What to do, and what behaves differently, when you move to a newer version. Newest first. Every entry names the version that introduced the change; the full list of changes per version is in [CHANGELOG.md](./CHANGELOG.md).

Until 1.0, minor versions (0.x) can contain breaking changes.

A schema change needs a migration on Postgres and SQLite: run `payload migrate:create`, review the file, then `payload migrate`. In development with schema push, Payload applies the change on the next start. MongoDB needs nothing unless an entry says so.

## Unreleased

### Removed type exports `ResolvedStep` and `WorkflowJobMeta`

The main entry no longer exports the types `ResolvedStep` and `WorkflowJobMeta`. They describe internal state of the workflow executor and appear in no public function or option. If you imported one, define the fields you use in your own type. Use `StepResult` and `ExecutionContext`, which are still exported, for the results and context of a run.

No schema change.

### Published package has no source maps

The package no longer contains `.js.map` files. Stack traces point at the compiled JavaScript in `dist/`, which keeps the names of the TypeScript source.

## 0.14.0

### Scheduled triggers use croner 11

The plugin reads cron expressions with [croner](https://github.com/Hexagon/croner). The dependency moved from `^9.1.0` to `^11.2.0`. Most expressions run exactly as before. The differences are below.

No schema change, and nothing to do unless one of these cases describes a trigger of yours.

**Steps with a numeric start keep working.** croner 10 refuses steps such as `5/10` or `/10` by default. The plugin turns on croner's `sloppyRanges` option, so these expressions are still accepted on save and still fire. `5/10 * * * *` runs at minute 5, 15, 25 and so on, as before.

**`?` is now a plain wildcard.** croner 9 replaced `?` with the current value of that field each time it read the expression. The plugin reads the expression on every tick, so a schedule with `?` fired at unpredictable times. Now `0 ? * * *` runs every hour, and `0 0 ? * MON` runs every Monday. If you used `?` to mean something else, replace it with a fixed value.

**Day fields that start with `*` count as unrestricted.** `0 12 *,1 * MON` ran every day and now runs on Mondays only. `0 12 L,* * MON` ran on Mondays only and now runs every day.

**`SUN-SUN` means Sunday only.** It ran every day before.

**Daylight saving time changes.** This only matters for a trigger whose timezone (or the server timezone, when the trigger has none) moves its clocks. Times below are for Europe/Amsterdam, where 02:00 to 03:00 is skipped in spring and repeated in autumn.

- A fixed-time schedule, such as `30 2 * * *`, in the skipped hour now runs at the first time after the gap (03:00). It ran at 03:30 before.
- A fixed-time schedule in the repeated hour now runs once, at the first 02:30. It ran at the second 02:30 before.
- A schedule with a wildcard or step in the minutes or hours, such as `*/30 2 * * *`, no longer runs in the skipped hour. Before, it ran at 03:00 and 03:30 instead.
- Such a schedule now runs in both copies of the repeated hour. Before, it ran in the second copy only, so an hourly `0 * * * *` skipped one run that night.

If a cron expression is refused by croner 11 after the upgrade, the trigger does not fire. Your host still starts. Every tick logs the warning `Skipping scheduled trigger with an invalid cron expression` with the trigger ID and the expression, and saving the trigger shows the error in the admin panel. None of the cases above leads to this.

## 0.13.0

The next release is 0.13.0. A caret range does not reach it: for a 0.x version npm and pnpm read `^0.11.0` as "0.11.x only" and `^0.12.0` as "0.12.x only". To get the changes below, raise the range in your `package.json` to `^0.13.0` yourself.

After installing, run `payload generate:importmap` (see [The Webhook Secret input](#the-webhook-secret-input-works-in-the-admin-panel-and-masks-what-you-type)).

### Node.js 18 and 20 are no longer supported

**Breaking for a project on Node.js 18 or 20, or on an older release of 22 or 24.** `engines.node` was `^18.20.2 || >=20.9.0` and is now `^22.23.5 || ^24.22.3 || >=26.13.1`: Node.js 22 from 22.23.5, Node.js 24 from 24.22.3, or 26.13.1 and newer. `node --version` shows what your project runs on.

It is the range Payload 3.94.0 to 3.96.0 declare. The plugin's tests run on Payload 3.96.0 and on Node.js 22, and no CI job ever ran the plugin on Node.js 18 or 20, so the old range promised versions that nothing checked.

What you see on a Node.js outside the range: npm prints `npm warn EBADENGINE Unsupported engine` for the package and installs it anyway, and pnpm installs it without a message. With `engine-strict` set, both refuse to install: npm with `EBADENGINE`, pnpm with `ERR_PNPM_UNSUPPORTED_ENGINE`. No code was changed for this, so nothing new fails at run time.

What to do: move the project to a Node.js release in the range. If you cannot yet, stay on 0.12.0, the last version that declares the old range.

For an older Payload this is stricter than Payload's own requirement. The plugin still accepts `payload` `^3.79.1`. Payload 3.79.1 to 3.90 declare `^18.20.2 || >=20.9.0`, 3.91 declares `>=20.18.1`, and 3.92 and 3.93 declare `^22.23.4 || >=24.22.1`.

A project on Payload 3.79.1 to 3.93 and on Node.js 20 satisfies Payload but not this package: it gets the engines warning from the plugin alone, and with `engine-strict` the install fails. The peer range was left as it is on purpose, so such a project gets no unmet-peer warning for Payload. The plugin's tests run on Payload 3.96.0 only; 3.79.1 to 3.95 are accepted and not tested.

No schema change.

### Duplicating a workflow

**Breaking for code that duplicates a workflow with `payload.duplicate`:** the copy no longer references the original's step and trigger documents, it is disabled, and it does not run as `system`.

**Duplicate** on a seeded workflow failed with `400 The following field is invalid: runAs` for every user without the `runAs.allowSystem` permission, because the copy asked for `system`. For a user with that permission it made a copy that ran as `system`. A second duplicate of a workflow with a slug failed on the unique `slug`, because both copies got the same one.

A copy also referenced the same step and trigger documents as its original, so one event ran both workflows, and the steps of a copy of a read-only workflow could not be edited.

A duplicate is now a workflow of its own, in the admin panel, through REST and GraphQL and with `payload.duplicate`:

- **Steps and triggers:** each step document and trigger document the original uses is copied, and the duplicate uses the copies. A copy has the original's name followed by ` (copy)`. Step slugs, dependencies, conditions and `inputOverrides` are on the workflow and stay as they are. A workflow step without a `stepName` gets the original step document's name as its `stepName`, so expressions that name a step by its display name still resolve.
- **`enabled`: `false`.** The copied triggers listen to the same events as the original's, and the disabled copy keeps one event from running both. Enable the copy when it should run. A copy made in the admin panel is a draft as well, as before.
- **Webhook triggers:** the copied trigger gets the original's path followed by `-copy-` and six random characters, and no secret. The endpoint answers `401` for it until a secret is set. Until then the trigger document cannot be saved without one.
- **Scheduled triggers:** `lastFiredAt` of the copied trigger is the time of the copy.
- **`name`:** the original's followed by ` (copy)`.
- **`slug`:** the original's followed by `-copy-` and six random characters, instead of Payload's ` - Copy`.
- **`runAs`:** `trigger-user` when the original has it, otherwise the mode of a new workflow, which is `author` for a user. `system` is never copied. A user who may choose `system` can set it on the copy.
- **`runAsAuthor`:** the user who made the copy.
- **`readOnly`:** `false`.

A duplicate made with access control (the admin panel, REST, GraphQL, the Local API with `overrideAccess: false`) needs a user who may read the original's steps and triggers and create steps and triggers. Otherwise it is refused with status 403. With the plugin's default access, every user who may duplicate a workflow may do both.

The copies are written in the database transaction of the duplicate. On a database without transactions (SQLite unless you configured `transactionOptions`), a duplicate that fails at the last moment, for example in an `afterChange` hook of yours, can leave copied steps and triggers behind that no workflow uses.

What to do:

- In the admin panel: nothing. After duplicating, enable the copy and publish it, and give a copied webhook trigger a secret.
- Code that calls `payload.duplicate` on a workflow: pass what you want different in `data`, which wins over these defaults. `data: { enabled: true }` makes a copy that runs at once, and `data: { runAs: 'system' }` one that runs as `system`. A trigger or step document you name in `data` that the original does not use is used as it is, not copied. Set the secret of a copied webhook trigger with `payload.update` on `automation-triggers` (`data: { webhookSecret }`).
- Copies made with a version of `main` between 0.12.0 and this release still share their steps and triggers with the original. No released version made such copies.

No schema change.

### A trigger or step that fails validation is refused with status 400

Saving a trigger document that breaks one of these rules used to answer `500 Something went wrong.`, and the admin form stayed as it was without a message. The same save now answers `400` with a Payload validation error that names the field:

| Rule | Field |
|---|---|
| A collection hook trigger needs a collection | `collectionSlug` |
| A global hook trigger needs a global | `globalSlug` |
| A hook trigger needs a hook | `hook` |
| A scheduled trigger needs a schedule, and the schedule must be a cron expression | `schedule` |
| The time zone of a scheduled trigger must be an IANA zone | `timezone` |
| A webhook trigger needs a path, and the path is one segment without whitespace | `webhookPath` |
| A webhook trigger needs a secret | `webhookSecret` |

A step document without a `type` is refused the same way, by the field's own `required` rule (`400`, field `type`).

In the admin panel a toast says `The following field is invalid:` followed by the field's label (`Webhook Secret`, `Schedule`), and the message appears at the field. The form can only mark the field when the response still carries Payload's validation error as Payload built it, with `name: "ValidationError"` and `data.errors`.

If your app returns only the `message` of an error (seen in a production build that loaded two copies of Payload), the toast is all the form shows, for these errors and for Payload's own.

The validation errors the plugin raises for a workflow's `runAs` and for the slugs of its steps carry the field's label too: their message now reads `The following field is invalid: Run As` and `… Steps 2 > Slug`, where it used to name `runAs` and `steps.1.slug`. The `path` of each error is unchanged.

What to do: nothing, unless code of yours reads the message of the error a Local API call throws for one of these saves. For a trigger, the error is now a Payload `ValidationError`: its `message` is `The following field is invalid: <label>`, and the sentence that used to be the message (for example `Webhook path must be a single path segment without whitespace`) is in `error.data.errors[0].message`, next to the field in `error.data.errors[0].path`.

### The Webhook Secret input works in the admin panel and masks what you type

On Payload versions that make virtual fields read-only in the admin panel (seen in 3.94.2 and 3.96.0), the **Webhook Secret** input of a trigger was disabled, so a webhook trigger could only be created, and its secret only rotated, through the API. The input is enabled again.

The input is now a password input: the secret shows as dots while you type, and the browser does not offer earlier values. For that the field is rendered by a component of the plugin, `@xtr-dev/payload-automation/client#WebhookSecretField`.

**What to do: run `payload generate:importmap` and commit the result.** With an import map that lacks the component, the admin panel shows no Webhook Secret input at all, in development too, and Payload logs `getFromImportMap: PayloadComponent not found in importMap` for it.

Nothing else about the secret changes: the field is still a text field in the API, only its hash is stored, and no response returns the secret or the hash after a save. While a trigger form is being edited, the admin panel sends the form's values to your server to validate them and gets them back, the typed secret included. Payload's forms work that way for every field, and the plugin cannot keep one field out of it.

No schema change.

### `jsonata` 2.2.1 or newer is installed

The plugin evaluates the expressions in conditions and step inputs with [`jsonata`](https://www.npmjs.com/package/jsonata), on your server. Its dependency range was `^2.1.0` in every version from 0.0.45 to 0.12.0 and is now `^2.2.1`.

`jsonata` 2.1.0 to 2.2.0 have five published advisories. Three of them let a crafted expression run arbitrary code ([GHSA-8gq3-vp5j-2grp](https://github.com/advisories/GHSA-8gq3-vp5j-2grp), [GHSA-2943-5xfg-gq5f](https://github.com/advisories/GHSA-2943-5xfg-gq5f), [GHSA-66mm-25pp-rfff](https://github.com/advisories/GHSA-66mm-25pp-rfff)), one lets an input to `$toMillis` exhaust the server ([GHSA-86vw-mfpg-wwv9](https://github.com/advisories/GHSA-86vw-mfpg-wwv9)), and one is a prototype pollution ([GHSA-663r-x48j-fg8p](https://github.com/advisories/GHSA-663r-x48j-fg8p)). In this plugin an expression is written by whoever may create or edit a workflow, a step or a trigger, so with a vulnerable `jsonata` those users could run code on the server.

Whether your project has a vulnerable version depends on when its lockfile resolved `jsonata`: 2.2.1 came out on 19 May 2026, and a lockfile written before that day keeps 2.1.0, 2.1.1 or 2.2.0 until something updates it. `pnpm why jsonata` or `npm ls jsonata` shows the installed version.

What to do: nothing after installing this release, which cannot resolve to a version below 2.2.1. If you stay on an older version of the plugin for now, run `pnpm update jsonata` or `npm update jsonata`; the old range accepts the fixed versions.

No schema change.

## 0.12.0

### The `./rsc`, `./views` and `./fields` entry points are gone

**Breaking for a host that imports from one of them.** `@xtr-dev/payload-automation/rsc` and `@xtr-dev/payload-automation/views` exported nothing, and `@xtr-dev/payload-automation/fields` exported only `WorkflowFields`, an empty object. All three are removed from the package, so an import from one of them no longer resolves: Node reports `Package subpath './rsc' is not defined by "exports"`, and TypeScript and bundlers report a module that cannot be found.

What to do: delete the import, and any use of `WorkflowFields`. Nothing replaces them, because none of them did anything. The entry points `@xtr-dev/payload-automation`, `/server` and `/client` are unchanged.

No schema change.

## 0.11.0

### A document step whose `id` comes out empty fails

The `read-document`, `update-document` and `delete-document` steps now check their `id` input before they run.

What changes:

- **A step with an `id` expression that evaluates to nothing fails**, with `Input "id" is empty: its expression evaluated to no value, so there is no document to act on`. Until now a `read-document` step in that case ran its `where` query instead, and without `where` it returned the first 10 documents of the collection, with the first of them as `doc`. A `delete-document` step with both `id` and `where` deleted the matches of `where`. An `update-document` step already failed, with `Document ID is required`.
- **An `id` that is a document or a `{ relationTo, value }` relationship value is accepted**, and the step uses its ID. Until now the step looked up the text `[object Object]` as the ID and failed.
- **Any other object, a list or a boolean as `id` fails** with `Input "id" is not a document ID: got …`.
- The stored input of such a step shows the ID, also when the expression returned a document.

What to do:

- **A step of yours relied on an empty `id` to fall back to `where`:** give the two cases a step each, and a `condition` on both. A step without an `id` reads or deletes by `where` as before.
- **You test relationship values with `$type(…) = "object"`:** nothing. The expression gives the same result. `$id(value)` is the shorter form, see [Relationship fields](./docs/expressions.md#relationship-fields).
- **An expression of yours binds its own `$id` variable:** nothing. A variable an expression binds itself takes precedence over the new function.

No schema change.

## 0.10.0

### Workflows no longer start themselves, and chains of workflows are limited

**Breaking: a workflow that was meant to start itself, or a chain of workflows more than six runs long, stops early.** Up to 0.9.0 nothing limited this, and the README told you to give a self-triggering workflow a `condition` that turns false.

What changes:

- An operation made by a step never starts the workflow that step belongs to. An `afterChange` workflow on `orders` whose step updates the order now runs once per change, with or without a condition.
- Workflows started by the steps of other workflows are counted. A run nobody's step started is at depth 0; a workflow that would run at a depth above 5 is not started.
- A workflow that is left out gets no run. The log has a warning that names it, the workflow whose step would have started it, and the depth.

What to do:

- **You gave triggers a `condition` to stop a loop:** nothing. The condition still works, and is no longer needed for a workflow that only has to be kept from starting itself.
- **A workflow of yours starts itself on purpose** (it works through a list one document per run, or counts down): set `loopGuard: { allowSelfTrigger: true }`. It then starts itself at most `maxDepth` times in a row, so raise `maxDepth` to the longest chain you expect, or set it to `0` for no limit.
- **You have a chain of more than six workflows that start each other:** raise `loopGuard.maxDepth`.
- **You have custom steps that call the Local API:** pass the step's `req` to those calls (`req.payload.update({ ..., req })`, or spread `getRunAs(req).access`). The plugin recognises a step's operation by that request. A call without it is not covered by either rule, as before.

```typescript
workflowsPlugin({
  loopGuard: { allowSelfTrigger: true, maxDepth: 20 },
})
```

Also new: a step that calls `triggerWorkflowById` or `triggerCustomWorkflow` with its `req` gets `status: 'skipped'` with `reason: 'loop-self'` or `'loop-depth'` when the rules refuse the start. Jobs of the task `automation-workflow-run` have a new optional input `depth`; jobs queued by an earlier version have none and count as depth 0. No schema change: a job's input is stored as JSON.

Details: [Workflows that start workflows](./docs/triggers.md#workflows-that-start-workflows).

### A trigger or step that a workflow uses cannot be deleted

**Breaking for users and API clients that delete such documents.** Deleting a document of `automation-triggers` or `automation-steps` that a workflow still uses is refused with status 409 and a message that names the workflows: `This step cannot be deleted: it is used by the workflow "Order mails". Remove it from that workflow first (also from an unpublished draft).` Until now the delete went through, and the workflow could no longer start (a missing step) or never fired again (a missing trigger).

What to do: take the document out of the workflow, save, then delete it. An unpublished draft of a workflow counts as using the document; older versions in its history do not.

The rule holds wherever access control applies: the admin panel, REST, GraphQL, and Local API calls with `overrideAccess: false`. A bulk delete refuses the used documents and deletes the others. Local API calls without access control (`overrideAccess: true`, the default) are not affected, so scripts and the seeder work as before. No schema change.

### `runId` is an empty string whenever no run exists

**Breaking for code that compares `runId` with `'failed'`.** `triggerCustomWorkflow` returned `runId: 'failed'` for a workflow that failed before its run was created (a step document that is gone, a request whose transaction has ended). That result now has `runId: ''`, like a deferred and a skipped result. Test `status === 'failed'` for the failure and `runId !== ''` for "a run exists". `triggerWorkflowById` throws in those cases and is unchanged.

### Only published workflows run

**Breaking: publish the workflows that should keep running.** A workflow whose `_status` is `draft` no longer runs, whatever starts it. Up to 0.9.0 a draft ran like a published workflow and `enabled` was the only switch.

What to do before or right after you upgrade:

1. List the enabled workflows that are still drafts:

   ```typescript
   const { docs } = await payload.find({
     collection: 'workflows',
     where: { and: [{ enabled: { equals: true } }, { _status: { equals: 'draft' } }] },
     pagination: false,
   })
   ```

2. Publish the ones that should run, in the admin panel (*Publish changes*) or from code:

   ```typescript
   await payload.update({ collection: 'workflows', id, data: { _status: 'published' } })
   ```

3. Code that creates workflows through the Local API or REST: add `_status: 'published'` to the data. Without it Payload stores a draft.

The plugin logs one warning at startup with the number and names of enabled workflows that are drafts (`2 enabled workflows are drafts and do not run: …`), so the ones you missed show up in the log.

Workflows from `seedWorkflows` need nothing: they are stored as published, and the ones an earlier version stored as drafts are published at startup, before any trigger can fire.

What each way of starting a workflow does with a draft:

| Started by | A draft workflow |
|---|---|
| Collection and global hooks | Is not started. Nothing is stored |
| Scheduled trigger | Is not started, and gets no entry in the result of `runScheduledTriggers`. The occurrence is used up, as for a disabled workflow |
| Webhook | Is not started and gets no entry in the response, as for a disabled workflow |
| `triggerWorkflowById` | Resolves to `{ status: 'skipped', reason: 'draft', runId: '' }` and logs a warning |
| `triggerCustomWorkflow` | The same result as that workflow's entry in the array |
| `retryWorkflowRun` | Throws: the run of a workflow that was unpublished since cannot be retried until it is published again |
| A queued run (`execution.mode: 'queue'`) whose workflow is unpublished before its job runs, also one that waits for a step retry | Ends as `failed` with the reason; no step runs |

A published workflow with a newer draft (*Save draft* on a published workflow) keeps running as it was published; the draft runs once it is published. Unpublishing a workflow stops it.

`TriggerResult` has a new optional field `reason` (`'draft'` or `'condition'`) on skipped results. No schema change.

### Runs can be cancelled

Not breaking, and no schema change: `cancelled` was already an option of a run's `status`.

The new `cancelWorkflowRun(payload, runId)` sets a pending or running run to `cancelled` (see [Cancelling a run](./docs/runs.md#cancelling-a-run)). Nothing changes until you call it. Once you do, code of yours that reads runs can meet two things it could not meet before:

- a run with `status: 'cancelled'`. Code that treats every run that is not `completed` as `failed`, or that waits until a run is `completed` or `failed`, needs a third case;
- on such a run, steps with `status: 'skipped'` and `output.reason: 'Workflow run cancelled'`.

`retryWorkflowRun` accepts a cancelled run.

### A step input expression that fails now fails the step

**Breaking.** A step input wrapped in `{{ }}` whose expression did not parse, failed while it ran, or took longer than 5 seconds used to be handed to the step as its own text, braces included: the step ran with it (an email sent to the address `{{trigger.doc.email}}`) and the run was stored as `completed`. The step now fails before its task runs, with the error `The expression in input "<path>" could not be evaluated: <reason>`.

Its retry policy does not apply; the workflow's `errorHandling` does, so under `stop` (the default) and `retry` the run ends as `failed`.

An expression that evaluates to nothing (a field that is not there) is not a failure, as before: the key is left out.

What to change:

- Look through stored runs for step inputs that still hold `{{`: those are the expressions that failed silently, and their workflows will now fail at that step. Fix the expression.
- Text that starts with `{{` and ends with `}}` but is meant literally, such as a template for another system (`{{name}}, welcome to {{site}}`), now counts as one expression and fails. Write it as a JSONata string: `{{"{{name}}, welcome to {{site}}"}}`. Text that only starts with `{{`, or has `{{ }}` somewhere inside, is passed through as before.

### `triggerWorkflowById` and `triggerCustomWorkflow` evaluate the trigger's condition

**Breaking.** A manual trigger's `condition` was ignored by both functions, so a workflow whose trigger said `trigger.data.source = "import"` also ran for any other data. The condition is now evaluated the way it is for hook, webhook and scheduled triggers, against `trigger.data` (the data you pass), `trigger.type`, `trigger.triggeredAt` and, for `triggerCustomWorkflow`, `trigger.user`. A condition that cannot be evaluated counts as false.

When the condition is false the workflow is not started and nothing is stored. The result says so:

```typescript
const result = await triggerWorkflowById(payload, workflowId, 'manual', { source: 'other' })
// { status: 'skipped', runId: '', workflowId, workflowName }
```

`triggerCustomWorkflow` returns such a result for each workflow it skipped, next to the results of the ones it started. A call inside an open transaction evaluates the condition right away, so a skipped result is never a deferred one.

What to change:

- `TriggerResult['status']` has a third value, `'skipped'`. Code that treats every status other than `'failed'` as "a run exists" must handle it; a skipped result has an empty `runId`. TypeScript reports a `switch` over the status that is meant to be exhaustive.
- Trigger documents of type `manual` that have a condition: until now it had no effect. Check that it says what you want, or clear it. Find them with `payload.find({ collection: 'automation-triggers', where: { and: [{ type: { equals: 'manual' } }, { condition: { exists: true } }] } })`.
- Runs started by `triggerCustomWorkflow` now record the trigger document that fired (`firedTrigger`), as those of `triggerWorkflowById` already did.

No schema change.

### `PAYLOAD_AUTOMATION_LOG_LEVEL` now sets the level of the plugin's log lines

The variable had no effect on what the plugin logged through Payload's logger: every line followed the level of Payload's logger, which is `info` unless you changed it. It now does what the README says, for every way a workflow starts, hooks and webhooks included.

What you notice: without the variable the level is `warn`, so the plugin's `info` lines (`Starting workflow execution`, `Step completed successfully`, `Seeded workflow: …` and the like) are no longer written. Set `PAYLOAD_AUTOMATION_LOG_LEVEL=info` to get them back, or `debug` for more; `debug` and `trace` now work without lowering the level of Payload's logger.

A value that is not a log level counts as `warn`, with a warning at startup. Lines that a step's task handler writes itself (the HTTP step's `HTTP request completed`) still follow Payload's logger.

### Seeded workflows are stored as published

A workflow from `seedWorkflows` was stored with `_status: 'draft'`, and since it is read-only nobody could publish it: the admin panel showed it as a draft for ever. The seeder now stores it as published, and on the next startup publishes the seeded workflows that are still drafts (one update each, which adds a version). Nothing changes in when a workflow runs: that is decided by `enabled`, not by this status. No schema change.

### A seed trigger on an unlisted collection or global gets a readable error

A `seedWorkflows` entry with a `collection-hook` or `global-hook` trigger on a slug that is not in `collectionTriggers` / `globalTriggers` was rejected with `The following field is invalid: Collection Slug`. The `Failed to seed workflow` error now names the slug and the option to add it to. As before, that workflow is not seeded and the others are.

### The stored `context` of a run holds each step under its name as well

In `workflow-runs.context.steps`, the entry under a step's name (when that differs from its slug) was the text `[Circular Reference]`. It is now the same entry as under the slug, so the record matches what expressions could read.

The same holds for any other object that appears twice in what a run stores (`triggerData`, `context`, `inputs`): each occurrence is stored in full, and the placeholder is only left for an object that contains itself. Runs stored earlier are not changed. Run records grow by the size of the repeated entries.

## 0.9.0

### Step types are registered whatever your `jobs` config looks like

A Payload config with a `jobs` key but no `tasks` array (for example only `autoRun`) used to leave all of the plugin's step types unregistered, and every step failed with `The following field is invalid: Task Slug`. The plugin now adds its tasks to any `jobs` config and keeps your other settings. Nothing to do; a `tasks: []` you added as a workaround can stay or go.

### The HTTP step fails on a 4xx or 5xx response

**Breaking.** A response with status 400 or higher now fails an `http-request-step`, with the status as its error (`HTTP 404 Not Found`). Up to 0.8.0 the step succeeded and the workflow went on. The workflow's `errorHandling` and the step's retry policy now apply to such a response, and the step's own `retries` re-send the request after a 408, 429 or 5xx response (up to 0.8.0 only after network errors).

What to change:

- A workflow that expects error statuses and tests `steps.<slug>.output.status` in a later condition: set `failOnErrorStatus: false` in that step's configuration (the checkbox *Fail on error status* in the admin panel, or the key in `config` / `inputOverrides` and in `seedWorkflows`). Step documents stored before this version have no such key and fail on error statuses.
- A failed step has no output, so the body of an error response is only available with `failOnErrorStatus: false`.
- Workflows with `errorHandling: 'stop'` (the default) now end as `failed` where they used to complete. Look for runs that completed with a step output `status` of 400 or higher to find the workflows this affects.

Details: [When the step fails](./docs/http-request-step.md#when-the-step-fails).

### The HTTP step refuses internal addresses

**Breaking for workflows that call services on your own network.** An `http-request-step` no longer connects to loopback, private, link-local and other non-public addresses, whether the URL names them, its host name resolves to them, or a redirect leads to them. The step fails with `Request refused: …`.

What to change: list the internal services your workflows call in the new plugin option.

```typescript
workflowsPlugin({
  httpStep: { allowInternalAddresses: ['127.0.0.1', '10.20.0.0/16', 'billing.internal'] },
})
```

`allowInternalAddresses: true` restores the behaviour of 0.8.0 for every address. What the check covers and what it does not: [Internal addresses are blocked](./docs/http-request-step.md#internal-addresses-are-blocked).

Also different, because the step now makes its requests with `node:http` instead of `fetch`:

- Error texts: `Network error: connect ECONNREFUSED 203.0.113.7:443` instead of `Network error: fetch failed`.
- `timeout` applies to each request separately, also to each of the step's `retries`.
- A URL with credentials (`https://user:password@host/`) is sent with basic authentication; `fetch` refused such a URL.
- A redirect to another origin is followed without credential headers, including a custom API key header. `fetch` only dropped `Authorization`, `Cookie` and `Proxy-Authorization`.
- The request carries no `Accept-Language` and `Sec-Fetch-Mode` headers, which `fetch` added.

### Credentials are replaced by `[redacted]` in stored runs

Runs and step jobs used to store the input of every step as resolved, including bearer tokens and `Authorization` headers. They now store the text `[redacted]` in place of `token`, `password` and `headerValue` inside `authentication`, of credential headers inside `headers`, of an `Authorization` key anywhere, and of the password in a URL.

This holds for every step type. The request is sent with the real values. No schema change.

What you can notice:

- An expression in a later step that reads a credential from an earlier step's input (`{{steps.login.input.authentication.token}}`) now gets `[redacted]`. Read it from where the earlier step got it instead.
- Code that reads `stepResults[].input` of a run finds `[redacted]` in those places.
- Runs stored before this version keep the credentials they hold. Delete those runs, or rotate the credentials, if readers of `workflow-runs` should not have them. When such a run is retried, the inputs it hands to the new run are redacted.
- A step type whose `handler` is a module path string, or one added to `jobs.tasks` after the plugin, still has the real values on its job in `payload-jobs`; its run shows `[redacted]`.

What is and is not recognised: [Credentials in stored runs](./docs/http-request-step.md#credentials-in-stored-runs).

### Secret-named values in a step's configuration reach the step

Up to 0.8.0 every key named `password`, `hash`, `salt`, `apiKey`, `apiKeyIndex`, `resetPasswordToken`, `resetPasswordExpiration` or `_verificationToken` was removed from a step's input, including the ones you wrote into the step's configuration. No schema change. What you can notice:

- An HTTP step with `authentication: { type: 'basic', username, password }` now sends the `Authorization` header. Up to 0.8.0 the request went out without it and the step still succeeded. If the endpoint accepted the request anyway, it now gets credentials.
- A `create-document` or `update-document` step whose `data` has a `password` (or `apiKey`) now writes it. Up to 0.8.0 creating a user this way failed with `The following field is invalid: password`, and an update left the password as it was. Check workflows whose configuration still holds such a key from an earlier attempt: it takes effect now.
- A custom step gets these keys when its configuration has them, also when the value is an expression (`password: '{{trigger.data.secret}}'`).
- The values are still not stored. Where the run's `stepResults[].input` and `context`, the step's job in `payload-jobs`, and `steps.<slug>.input` in later steps' expressions used to lack the key, they now have it with the text `[redacted]`. Inside a value an expression returns (`{{trigger.previousDoc}}`), the keys are still removed before the step gets it. See [Field policy](./docs/field-policy.md#why-a-policy-is-needed).
- A task whose `handler` is a module path string, or one added to `jobs.tasks` after the plugin, still gets its input without these keys.

### A failed HTTP step records its reason

The `error` of a failed `http-request-step` (and of the run) is now the reason, for example `Request timeout after 30000ms` or `Network error: connect ECONNREFUSED 203.0.113.7:443`, instead of `Task handler returned a failed state`. Code or conditions that compare the error with the old text need updating.

### Transaction handling comes from `@xtr-dev/payload-tx`

The plugin's own code for database transactions was replaced by [`@xtr-dev/payload-tx`](https://github.com/xtr-dev/payload-tx), which is installed with the plugin ([#90](https://github.com/xtr-dev/payload-automation/pull/90)). No schema change and no change to the plugin's options or functions. What you can notice:

- One warning in the log at startup when the database has no transactions (see [Databases without transactions](./docs/transactions.md#databases-without-transactions)). `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true` turns it off.
- A hook or a call (`triggerWorkflowById`, `triggerCustomWorkflow`, `retryWorkflowRun`, `runScheduledTriggers`) whose `req` still carries a transaction that the database has already ended starts no workflow: the hook logs a warning, the functions throw or return a failed result (see [A request whose transaction has already ended](./docs/transactions.md#a-request-whose-transaction-has-already-ended)). Up to 0.8.0 the workflow ran at once, also when the transaction had been rolled back.
- A workflow that was waiting for a commit is dropped when Postgres or SQLite could not commit the transaction because a statement in it had failed. Up to 0.8.0 it ran although nothing was stored.
- Claiming a queued run or a scheduled trigger's occurrence also moves the `updatedAt` of that `workflow-runs` or `automation-triggers` document.

## 0.8.0

### Workflows have a "Run as" setting, and new ones run as their author

**Breaking for hosts whose admins build workflows** ([#86](https://github.com/xtr-dev/payload-automation/issues/86)). A workflow created in the admin panel, or through REST or GraphQL, runs as its author from 0.8.0 on: its document steps act with the access of the user who last saved it (see [Run As](./docs/run-as.md)). Up to 0.7.1 every workflow acted with full access.

- Workflows stored before 0.8.0 keep running with full access. They have no `runAs` value, which means `system`; no data migration is needed. Runs stored before 0.8.0 have no `runAs` and `runAsUser` and ran as `system`.
- Seeded workflows (`seedWorkflows`) run as `system` unless their definition declares `runAs: 'trigger-user'`.
- Editing a workflow stored before 0.8.0 in the admin panel is refused until you either grant the editor `runAs.allowSystem`, or set the workflow's **Run as** to `author` or `trigger-user` in that save. The validation error on `runAs` says so. Decide which workflows need full access and grant `allowSystem` to the people who maintain them.
- The same holds for the trigger and step documents such a workflow uses: updating one is refused (403) for a user without `allowSystem` while a workflow that runs as `system` uses it, and for anyone but the author while a workflow that runs as its author uses it (see [Trigger and step documents of a workflow](./docs/run-as.md#trigger-and-step-documents-of-a-workflow)).
- A workflow created by your own code with `payload.create` and no `user` runs as `system`, as it did in 0.7. With a `user` (or a `req` that carries one) it runs as `author`; pass `runAs: 'system'` in `data` to keep full access.
- Custom steps that should honour the setting must pass `getRunAs(req).access` to their Local API calls (see [Custom steps](./docs/run-as.md#run-as-in-custom-steps)). Handlers that are not changed keep acting with full access in every mode.
- Under `author` and `trigger-user`, a task handler's `req.user` is the run-as user, not the user who fired the trigger. Under `system` it is the same as in 0.7.

The database schema changes:

- **Postgres and SQLite with migrations:** run `payload migrate:create` and apply the result. It adds `run_as` to `workflows` and `version_run_as` to `_workflows_v` (on Postgres with the enum types `enum_workflows_run_as` and `enum__workflows_v_version_run_as`), one `<auth collection>_id` column per auth collection to `workflows_rels` and `_workflows_v_rels` (for `runAsAuthor`), and `run_as` (enum `enum_workflow_runs_run_as`), `run_as_user_relation_to` and `run_as_user_value` to `workflow_runs`. All are nullable and no existing row is changed.
- **Postgres and SQLite in push mode** (development): Payload adds the columns on the next start.
- **MongoDB:** nothing to do.

The author relationship points at the auth collections that are in the config when the plugin runs, plus `admin.user`. List `workflowsPlugin` after any plugin that adds an auth collection whose users should be able to author workflows. Adding or removing an auth collection later changes the `workflows_rels` columns, which needs a migration like any relationship change.

### `fieldPolicy` replaces `redactFields`

`fieldPolicy` ([#84](https://github.com/xtr-dev/payload-automation/issues/84)) adds allowlists and applies every rule to documents reached through relationships. `redactFields`, the option 0.7.0 introduced, keeps working. Each of its lists is a denylist:

```typescript
redactFields: { collections: { orders: ['accessToken'] }, hiddenFields: true, hideFromExpressions: true }
// is the same as
fieldPolicy: { collections: { orders: { deny: ['accessToken'] } }, hiddenFields: true, hideFromExpressions: true }
```

Both options can be set; denylists for the same slug are merged. A slug with an allowlist in `fieldPolicy` must not also appear in `redactFields`: that is rejected when the config is built.

One behaviour changed for existing `redactFields` users: from 0.8.0 a list applies to documents of that collection wherever a workflow reaches them, including through relationships. In 0.7 it only applied to the document the plugin was handed.

No schema change.

## 0.7.1

### Starting a workflow from code inside a transaction

`triggerWorkflowById`, `triggerCustomWorkflow`, `retryWorkflowRun` and `runScheduledTriggers` called with a `req` that is part of an open database transaction (Postgres, a MongoDB replica set, SQLite with `transactionOptions`) start the workflow when that transaction has committed, and return a result with `deferred: true` and a `completion` promise ([#81](https://github.com/xtr-dev/payload-automation/issues/81); see [Calls from code inside a transaction](./docs/transactions.md#calls-from-code-inside-a-transaction)). Up to 0.7.0 such a call failed its first step on Postgres and on a MongoDB replica set, and never returned on SQLite.

Code that reads `runId`, or the returned run of `retryWorkflowRun`, right after such a call must read it from `completion` instead. Calls without a `req`, with a `req` outside a transaction, or in queue mode are not affected. No schema change.

## 0.7.0

### Workflows triggered inside a transaction run after the commit

Hosts on Postgres, on a MongoDB replica set, or on SQLite with `transactionOptions`: a workflow triggered from a collection or global hook starts when the triggering operation's transaction has committed, and not at all when it is rolled back ([#77](https://github.com/xtr-dev/payload-automation/issues/77); see [Hooks and database transactions](./docs/transactions.md#hooks-and-database-transactions)).

Up to 0.6.1 such workflows failed at their first step on Postgres; on MongoDB with transactions they ran inside the hook, so steps could act on a change that was later rolled back, and a workflow on a `before*` hook ran before the change was written. No schema change.

### The `position` field on workflow steps was removed

**Breaking: schema change** ([#75](https://github.com/xtr-dev/payload-automation/issues/75)). Each entry of `workflows.steps` had a hidden `position` field of type `point`, left over from a visual builder that no longer exists. Nothing read it. On Postgres a `point` field is a PostGIS `geometry` column, so versions up to 0.6.1 could not create their schema on a server without the PostGIS extension.

- **Postgres and SQLite with migrations:** run `payload migrate:create` and apply the result. It drops the `position` column from `workflows_steps` and `_workflows_v_version_steps`. Stored values are deleted with the column.
- **Postgres and SQLite in push mode** (development): Payload drops the two columns on the next start and asks for confirmation because data is removed.
- **MongoDB:** nothing to do. Values already stored stay in the documents and are ignored.

Payload does not remove the PostGIS extension from a database that already has it. If nothing else in your project uses a `point` field, you can drop it yourself with `DROP EXTENSION postgis`.

### Duplicate or empty step slugs are refused on save

Saving a workflow in which two workflow steps share a slug, or one has an empty slug, fails with a validation error ([#78](https://github.com/xtr-dev/payload-automation/issues/78)). A workflow stored with duplicate slugs by 0.6.1 or older is not touched: it keeps running and can still be saved, until its step slugs are changed, and then they have to be unique. No schema change.

### `redactFields` added

New option, off by default ([#79](https://github.com/xtr-dev/payload-automation/issues/79)). See the 0.8.0 entry above for how it relates to `fieldPolicy`. No schema change.

## 0.6.0

### `discardRunWhen`

New workflow field ([#71](https://github.com/xtr-dev/payload-automation/issues/71)). Schema change: a `discard_run_when` column on the `workflows` table and its versions table `_workflows_v`.

## 0.5.0

- **Breaking:** the `read-document` step returns query results under `output.docs` ([#66](https://github.com/xtr-dev/payload-automation/issues/66)).
- **Breaking:** step retries, `errorHandling: 'retry'` and the workflow `timeout` are implemented ([#67](https://github.com/xtr-dev/payload-automation/issues/67)). Schema change: `attempts`, `last_error` and `next_retry_at` columns on the step results table of `workflow_runs`.
- **Breaking:** the unused `triggers` plugin option was removed, and `triggerCustomWorkflow` only starts workflows with a manual trigger ([#65](https://github.com/xtr-dev/payload-automation/issues/65)).
- Saving a global hook trigger with a hook that globals do not have is refused ([#64](https://github.com/xtr-dev/payload-automation/issues/64)).

## 0.4.0

- **Breaking:** with `errorHandling: 'continue'`, steps whose dependency failed are skipped instead of run ([#61](https://github.com/xtr-dev/payload-automation/issues/61)).
- **Breaking:** the unused `WorkflowLoggingConfig` type was removed ([#41](https://github.com/xtr-dev/payload-automation/issues/41)).
- Step results store the step's `slug` ([#63](https://github.com/xtr-dev/payload-automation/issues/63)). Schema change: a `slug` column on the step results table of `workflow_runs`. Runs stored by 0.3.0 or older have no slug on their step results; `findStepResult` and `retryWorkflowRun` with `resumeFromFailedStep` match those on the step name and on position instead.
- Expressions of hook triggers cannot reach the live `PayloadRequest` through `trigger.req` ([#56](https://github.com/xtr-dev/payload-automation/issues/56)).

## 0.3.0

Scheduled (cron) triggers fire through Payload's job scheduler ([#54](https://github.com/xtr-dev/payload-automation/issues/54)). Schema change: scheduled triggers add `timezone` and `last_fired_at` to `automation-triggers`, and the scheduled task makes Payload add its `payload-jobs-stats` global.

## 0.2.0

**Breaking:** `triggerWorkflowById` resolves with `status: 'failed'` and the failed run's id instead of throwing once a run exists, and refuses disabled workflows ([#53](https://github.com/xtr-dev/payload-automation/issues/53)).

## 0.1.0

- The automation collections can only be used by users who can access the admin panel ([#24](https://github.com/xtr-dev/payload-automation/issues/24)).
- Webhook triggers are served through an endpoint that requires the trigger's secret ([#15](https://github.com/xtr-dev/payload-automation/issues/15)). Schema change: the `webhook_secret_hash` column on `automation_triggers`.
- **Breaking:** the runtime trigger and execution types are exported from the main entry ([#35](https://github.com/xtr-dev/payload-automation/issues/35)).

Release notes from before 0.1.0 are in [changelog/HISTORY.md](./changelog/HISTORY.md).
