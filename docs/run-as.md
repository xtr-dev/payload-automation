# Run As: whose access a workflow's steps act with

Every workflow has a **Run as** setting (the `runAs` field). [Access control and Run As](#access-control-and-run-as) below has the table of the three modes; the rest of this page has the rules behind them.

The terms *workflow*, *trigger document*, *step document*, *workflow step* and *run* are defined under [Concepts](./concepts.md). The examples use an `orders` collection that is not part of the plugin.

| `runAs` | The steps act as |
|---|---|
| `author` | The user who last saved the workflow. |
| `trigger-user` | The user whose request fired the trigger; public access when nobody was logged in. |
| `system` | Nobody: full access (`overrideAccess: true`). |

## Access control and Run As

**Who may use the automation collections.** By default every operation on `workflows`, `automation-triggers`, `automation-steps` and `workflow-runs`, reads included, requires a user who can access the admin panel: a user of the `admin.user` collection who passes that collection's `access.admin`, if it has one. Users of other auth collections are refused.

Override an operation per collection with the `access` option, for example `access: { 'workflow-runs': { read: ({ req }) => Boolean(req.user) } }` to let every logged-in user read runs; operations you leave out keep the default.

Read-only (seeded) workflows, and the trigger and step documents they use, cannot be updated or deleted through the API, whatever the override. A trigger or step document that any workflow still uses cannot be deleted either: the delete is refused with status 409 and the names of those workflows, until the document is taken out of them (an unpublished draft of a workflow counts, its older versions do not).

In a bulk delete only the used documents are refused. Code that calls the Local API without access control (`overrideAccess: true`, its default) is not held up by either rule.

**Whose access the steps act with** is the workflow's **Run as** field (`runAs`):

| `runAs` | The steps act as | Default for | Notes |
|---|---|---|---|
| `author` | The user who last saved the workflow | Workflows created in the admin panel, REST or GraphQL | Saving a workflow makes you its author. For hook triggers the document that fired the hook (`trigger.doc`, and the other documents in the trigger data) is reduced to what the author may read, which costs a user lookup and access checks on every event |
| `trigger-user` | The user whose request fired the trigger; public access when nobody was logged in | | Not available with scheduled and webhook triggers |
| `system` | Nobody: full access | Workflows from `seedWorkflows` or created by code without a user | Nobody may choose it in the admin panel until you grant it with `runAs.allowSystem` |

The setting applies to the four document step types. `http-request-step`, `send-email` and custom step types that do not call `getRunAs` are not limited by it. Rules for authors, trigger and step documents shared between workflows, queued runs and custom steps: [run-as.md](./run-as.md).

## What a mode changes

Under `author` and `trigger-user` the built-in document steps (`create-document`, `read-document`, `update-document`, `delete-document`) call the Local API with `overrideAccess: false` and that user. Your collections' access control then decides, as it would for a request by that user:

- Collection access applies to every operation. A step the user may not perform fails, and the run with it (subject to the workflow's `errorHandling`), with an error that names the mode and the user:

  ```text
  Access denied: the workflow runs as its author (users:12), who may not create documents in "orders". (You are not allowed to perform this action.)
  ```

- A query constraint returned by an access function is applied: a read step returns only the documents the user may read, and reading, updating or deleting a single document outside the constraint fails.
- Field access applies: a field the user may not read is absent from a step's output, and a field the user may not write is ignored on create and update.
- Documents populated through relationships (`depth`) are read with the same user's access, at every depth.

The `http-request-step` and `send-email` steps involve no access control and behave the same in every mode. A [field policy](./field-policy.md) stays the ceiling in every mode, `system` included: it is applied after access control, to whatever the step returned.

## Which mode a workflow gets

| How the workflow is saved | Mode when `runAs` is not given |
|---|---|
| Admin panel, REST or GraphQL | `author` |
| `seedWorkflows` | `system`. A seed definition may declare `runAs: 'trigger-user'`; `'author'` is rejected with a `Failed to seed workflow` error, because a workflow defined in code has no author. |
| Local API without `overrideAccess: false`, without a `user` | `system` |
| Local API with a `user` (or a `req` that carries one) | `author` |
| A stored workflow without a `runAs` value | `system` |
| Duplicate (admin panel, REST, GraphQL or `payload.duplicate`) | `trigger-user` when the original runs as the trigger user. Otherwise the mode of a new workflow saved the same way, so `author` for a user. |

A duplicate never takes `system` or the author over from the original. Someone who duplicates a seeded workflow gets a copy that runs with their own access, and its author is the user who made the copy. A user with the [`allowSystem` permission](#who-may-choose-system) can set the copy to `system` afterwards. A duplicate request that itself sends `runAs: 'system'` is checked like any other save.

A duplicate also gets its own step documents and trigger documents, copied from the original's, so the rules for [trigger and step documents](#trigger-and-step-documents-of-a-workflow) let the user who made the copy edit them: they are used by that user's workflow only. The copies are made with the access of the user who duplicates:

- The user must be allowed to read each step and trigger document of the original, and to create steps and triggers. Otherwise the duplicate is refused with status 403 and nothing is created. Without this rule a duplicate would hand a user documents they could not have made by hand, or the configuration of a step they may not read.
- A field of a step or trigger that the user may not read is not copied, and every rule your config has for creating a step or trigger applies to the copy.
- A copied webhook trigger has no secret, and the webhook endpoint answers `401` for it until the user sets one. The original's secret is stored as a hash and is never copied.
- A step document has no access setting of its own: it acts with the access of the workflow that uses it. A copied step therefore acts as the copy's user, never as `system` or as the original's author.

Code that calls `payload.duplicate` without `overrideAccess: false` is not asked for these permissions.

## The author

A workflow's author (`runAsAuthor`, a relationship to your auth collections) is set to the logged-in user on every save, whatever the request sends for the field. Editing a workflow therefore makes you its author: it runs with your access from then on, never with that of the user who created it. Code that saves a workflow through the Local API without a user leaves the author as it is.

The user is loaded from the database every time a run starts, so a run uses the account as it is at that moment (its role today, not the role when the workflow was saved). If the account no longer exists, the run is stored as `failed` with an error saying so, and no step runs. An account you deactivate without deleting it still counts as a user; let your access functions refuse it.

The author relationship points at the auth collections that are in the config when the plugin runs, plus `admin.user`. List `workflowsPlugin` after any plugin that adds an auth collection whose users should be able to author workflows.

## The trigger user

For a collection or global hook, the trigger user is `req.user` of the operation. For `triggerWorkflowById` and `triggerCustomWorkflow` it is the user of the `req` you pass. `triggerCustomWorkflow` without a `req` uses its `user` option, read as an id in the collection with the slug `users`; that slug is fixed. Without a user the run uses public access: what your access functions allow when `req.user` is `null`.

Scheduled and webhook triggers fire without a user. Saving a workflow as `trigger-user` while it has a scheduled or webhook trigger is refused with a validation error on `runAs`, and so is turning the trigger of such a workflow into a scheduled or webhook one (error on the trigger's `type`).

## Who may choose `system`

By default nobody can save a workflow that runs as `system` through the admin panel, REST or GraphQL. Grant it with the plugin option `runAs.allowSystem`. This example assumes your users have a `role` field:

```typescript
import { workflowsPlugin } from '@xtr-dev/payload-automation/server'

workflowsPlugin({
  runAs: {
    allowSystem: ({ req }) => req.user?.role === 'super-admin',
  },
})
```

The function is asked on create and on every update of a workflow whose mode is `system` after the save. That includes changing another field of a workflow that already runs as `system`: without the permission such an edit is refused with a validation error on `runAs`, and nothing is saved.

To edit it anyway, set **Run as** to `author` or `trigger-user` in the same save; the workflow then runs with that user's access. The plugin refuses instead of switching the mode for you, because a workflow that silently loses access tends to fail later, somewhere else.

Code that calls the Local API without `overrideAccess: false` is not asked: it can already do anything. That is how seeded workflows are saved as `system`.

## Trigger and step documents of a workflow

A workflow's steps and triggers are separate documents that other workflows can share. Editing one of them changes the workflow without saving it, so the same rules apply there. An update of a trigger document or step document through the admin panel, REST or GraphQL is refused with a 403 when a workflow that uses it:

- runs as `system` and you do not have the `allowSystem` permission, or
- runs as its `author` and you are not that author. Save the workflow first: you become its author, and can then change its trigger and step documents.

Trigger and step documents used only by `trigger-user` workflows, or by no workflow, are not restricted beyond the collection's access control.

**Deleting a document in use is refused.** A trigger or step document that a workflow references, in its stored version or in an unpublished draft, cannot be deleted through the admin panel, REST, GraphQL or a Local API call with `overrideAccess: false`: the request fails with status 409 and a message that names the workflows. Take the document out of those workflows first.

Trusted code (the Local API with its default `overrideAccess: true`) can still delete it; a deleted trigger stops the workflow from firing, and a deleted step document makes the workflow fail when it is triggered.

## The trigger document

A hook hands the plugin its documents with every field, whoever made the request. Under `author` and `trigger-user` the plugin reduces `trigger.doc`, `previousDoc`, `originalDoc`, `data`, the acting user and every document populated inside them to what the run's user may read, before the trigger's condition is evaluated and before anything is stored:

- A collection (or global) the user may not read at all: its documents keep only `id`, `createdAt`, `updatedAt` and `_status`.
- A collection whose read access returns a query constraint: the plugin looks the documents up with the user's access, and those not returned keep only their `id`. A document that cannot be looked up, because a delete hook fired for it or because it is not stored yet (`beforeChange` on create), is treated the same way.
- A field whose `access.read` refuses the user is removed. The function is called without a document, the way Payload calls it to work out what the admin panel may show. A function that allows a field only on certain documents will usually refuse, so the field is left out of the trigger document even where a read step would return it.

### What this costs

The cost is paid every time a hook reaches such a workflow, before its trigger's condition is evaluated (so also when the condition then turns out false): one query to load the user, one call of the read access function and of the field read access functions of each collection that can appear in the trigger document, and one query per collection with a query constraint. Access functions that query the database are therefore queried on every such event.

`author` is the default for workflows built in the admin panel, so this is the default cost of a hook-triggered workflow built there. Workflows that run as `system`, and manual, webhook and scheduled triggers, cost nothing extra.

## Queued and retried runs

With `execution.mode: 'queue'` the run stores who it acts as (the mode, and the user's collection and id), never what that user was allowed to do. When a job runner picks the run up, the workflow is read again, the user is loaded again and the trigger data is reduced again. A run whose user was deleted in the meantime fails without running a step.

`retryWorkflowRun` works the same way. Under `trigger-user` the retry acts as the user recorded on the original run, not as the user of the request that asked for the retry; if the original run did not run as `trigger-user` there is no such user, and the retry uses public access. With `resumeFromFailedStep`, step outputs are only reused when the retry acts as the same user in the same mode as the original run; otherwise every step runs again.

## On a run

Each run records `runAs` and `runAsUser` (`{ relationTo, value }`: the auth collection's slug and the user's id, as text, so the record survives the account). Both are shown in the sidebar of the run in the admin panel; the workflow shows **Run as** and its current author in its sidebar. A run without these fields ran as `system`.

## Run As in custom steps

The plugin cannot see into a custom step's handler. A handler that calls the Local API itself acts with full access, under every mode, unless it passes the options from `getRunAs` on:

```typescript
import type { TaskConfig } from 'payload'
import { getRunAs } from '@xtr-dev/payload-automation/server'

export const FindOrdersStep: TaskConfig<'find-orders'> = {
  slug: 'find-orders',
  inputSchema: [{ name: 'where', type: 'json' }],
  handler: async ({ input, req }) => {
    const { access } = getRunAs(req)
    // access is { overrideAccess, user, req }: spread it into every Local API call.
    const { docs } = await req.payload.find({ collection: 'orders', where: input.where, ...access })
    return { output: { docs }, state: 'succeeded' }
  },
}
```

`getRunAs(req)` takes the `req` the handler was called with and returns `{ access, mode, user }`:

- `mode` is the workflow's `runAs`.
- `user` is the loaded user, `null` under `system` and for an anonymous trigger.
- Under `author` and `trigger-user`, `access` is `overrideAccess: false` with the user and a request that carries it, and `req.user` in the handler is that user too (not the user who fired the trigger).
- Under `system`, and for a task that runs outside a workflow, `access` is `{ overrideAccess: true, req, user: req.user }`, which is what a Local API call does by default.

`access` already holds the request, so do not pass your own `req` as well: given a `req` that carries a user, the Local API ignores `user: null` and would act as that user for an anonymous run. A task whose `handler` is a module path string is not wrapped by the plugin and always gets `system`.
