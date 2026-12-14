# Concepts

The terms the rest of the manual uses, and how a workflow is put together.

| Term | What it is | Stored in |
|---|---|---|
| **Workflow** | Triggers, a list of workflow steps, and settings (`enabled`, `runAs`, `errorHandling`, `timeout`, `discardRunWhen`). It runs when any one of its triggers fires. The steps run in parallel, not in list order, unless they declare `dependencies` (see [Order and failure](./steps.md#order-and-failure)). `discardRunWhen` is an expression evaluated when all steps have finished: when it is true, the run is deleted instead of stored as `completed`. A workflow runs only when it is published and `enabled`: a draft (`_status: 'draft'`) never runs, and a published workflow with a newer unpublished draft runs as it was published. A workflow created through the Local API or REST is a draft unless the data has `_status: 'published'`. | `workflows` |
| **Trigger document** | One event to listen for: a `type` (`collection-hook`, `global-hook`, `scheduled`, `webhook`, or `manual` for a start [from code](./triggers.md#from-code)), the fields that type needs, and an optional `condition`. Workflows can share it. | `automation-triggers` |
| **Step type** | A [Payload task](https://payloadcms.com/docs/jobs-queue/tasks) passed in the `steps` option, identified by its slug (`send-email`). | your config |
| **Step document** | A reusable, configured step: a `name`, a step type and `config`, the input for the task. Workflows can share it. | `automation-steps` |
| **Workflow step** | One entry of a workflow's `steps` list: a reference to a step document plus what is specific to this workflow, namely a `slug` (unique in the workflow), and optionally `stepName`, `inputOverrides`, `condition` and `dependencies`. | inside the workflow |
| **Run** | One execution of a workflow: its trigger data, a result per workflow step, logs and a status. | `workflow-runs` |
| **Job** | A document in Payload's job queue. The plugin runs every attempt of a workflow step as one job, which it queues and executes itself right away. Payload deletes completed jobs by default. | `payload-jobs` |

**Input of a workflow step.** The input is `{ ...config, ...inputOverrides }`: a top-level key in the workflow step's `inputOverrides` replaces the same key of the step document's `config` as a whole (nested objects are not merged). The result is then searched for [expressions](./expressions.md) and handed to the task.

**Two ways to write a workflow.** In the admin panel you create the workflow and its trigger and step documents yourself. A `seedWorkflows` entry, as in the quick start, describes all of them in one object: each entry of `triggers` (`type`, `parameters`, `condition`) becomes a trigger document, and each entry of `steps` (`name`, `slug`, `type`, `input`, `condition`, `dependencies`) becomes a step document, which gets `input` as its `config`, plus a workflow step, which gets the same `input` as its `inputOverrides`.

Workflows created this way are read-only in the admin panel and the API, and are updated at startup when the code changes. The full format is in [SEEDING_WORKFLOWS.md](./SEEDING_WORKFLOWS.md).

**Duplicating a workflow.** **Duplicate** in the admin panel makes a workflow that shares nothing with the original, and so do `POST /api/workflows/:id/duplicate`, GraphQL and `payload.duplicate`. Every step document and trigger document the original uses is copied, with ` (copy)` after its name, and the new workflow uses the copies. That is how you change a read-only workflow: duplicate it and edit the copy and its steps.

- The copy is disabled (`enabled: false`), so an event the original listens to does not run both. Enable the copy when it is ready. A copy made in the admin panel is also a draft, which has to be published before it runs.
- A copied webhook trigger gets a path of its own, the original's followed by `-copy-` and six random characters, and no secret. It answers `401` until you set a secret on it.
- A copied scheduled trigger counts from the moment of the copy: occurrences before it do not fire.
- The copy runs with the access of the user who made it, unless the original runs as the trigger user. See [run-as.md](./run-as.md#which-mode-a-workflow-gets).
- You need permission to read the original's steps and triggers and to create steps and triggers. Without it the duplicate is refused with status 403 and nothing is created.
- Deleting a workflow, a copy or any other, leaves its step and trigger documents in place. Delete those yourself when no workflow uses them.

**Where steps run** is the plugin option `execution.mode`. With `'inline'` (the default) they run inside the hook or call that fired the trigger, which waits for them. With `'queue'` the trigger only stores a run with status `pending` and one extra job (`automation-workflow-run`); the steps run when your own Payload job runner processes that job, so nothing runs until you have one.
