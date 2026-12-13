# Seeding Read-Only Workflows

`seedWorkflows` creates template workflows on startup. They are marked `readOnly`, so users can look at them but not change or delete them.

## Behavior

- On each startup (`onInit`), every seed workflow whose `slug` doesn't exist yet is created, together with its triggers (in `automation-triggers`) and steps (in `automation-steps`). It is stored as published (`_status: 'published'`), which it has to be to run; a seeded workflow that a version up to 0.9.0 stored as a draft is published on the next startup, before any trigger fires.
- A workflow whose `slug` already exists is compared with its definition: `name`, `description`, triggers, steps and the optional settings the definition declares. If nothing changed it is left alone. Otherwise it is updated in place: the workflow keeps its id, and triggers and steps that did not change keep theirs, so existing `workflow-runs` still point at them. Steps are matched by `slug`, triggers by their content, so reordering triggers or steps, or adding one in front, keeps the existing documents. A changed trigger is updated in place when its type stays the same and no other workflow uses it: the document keeps its id, so the runs it fired still link to it, and a scheduled trigger keeps its `lastFiredAt` unless the schedule or timezone itself changed (the collection then starts counting from the time of the change, as it does for an edit in the admin panel). A trigger whose type changes, or one that another workflow also uses, is replaced by a new document; the old one is deleted unless another workflow still uses it, and runs it fired then no longer link to a trigger. A changed step is always replaced by a new document. If the update of the workflow fails, a trigger that was already updated in place gets its previous fields back.
- The optional settings are a workflow's `errorHandling`, `maxRetries`, `retryDelay`, `timeout`, `discardRunWhen` and `runAs`, and a step's `retryOnFailure`, `maxRetries` and `retryDelay`. A declared setting is written when the workflow is created and restored on startup when the stored value differs. A setting the definition leaves out gets the collection's default on create and is not compared or written afterwards, so removing a setting from the definition does not reset the stored value; declare the value you want instead (for example `retryOnFailure: false`).
- Step retry settings are stored on the step's `automation-steps` document, so changing one replaces that step document like any other step change.
- Nothing else is written. Other settings on the stored workflow (such as `enabled`) are kept. Removing a workflow from `seedWorkflows` does not delete it.
- If creating or updating a workflow fails partway, the triggers and steps created for that attempt are deleted again and an existing workflow stays as it was.
- Seeded workflows, and the triggers and steps they reference, can't be updated or deleted through the admin UI, REST, GraphQL or access-controlled Local API calls. The `readOnly` flag itself can only be set by the plugin's seeder.
- The admin panel shows a banner on read-only workflows.
- A read-only workflow can be duplicated by a user who may create workflows, steps and triggers. The copy is not read-only, and neither are its steps and triggers: it gets copies of the original's step and trigger documents, named after the originals with ` (copy)` added, which the user can edit. The copy's name also ends in ` (copy)`, and its slug is the original's followed by `-copy-` and six random characters. It does not run as `system`: see [Which mode a workflow gets](./run-as.md#which-mode-a-workflow-gets).
- A copy starts disabled, so the original and the copy do not both run on the same event. Enable it when it is ready; a copy made in the admin panel is also a draft and has to be published. A copied webhook trigger has a path of its own and no secret, and cannot fire until it is given one.
- The seeder never touches a copy. It finds a seeded workflow by its `slug`, and only updates or deletes trigger and step documents that workflow references.
- Step slugs must be unique within a workflow. A step without a `slug` gets its slugified name (`Send Email!` becomes `send-email`), so two steps with similar names can collide. A definition in which two steps resolve to the same slug, or a step resolves to an empty one, is rejected: nothing is created or changed for that workflow.
- A seed that fails (for example an unknown step type) is logged as `Failed to seed workflow`, with the rejected fields when it failed validation, and the others still run.

## Example

```typescript
import type { SeedWorkflow } from '@xtr-dev/payload-automation'
import {
  workflowsPlugin,
  CreateDocumentStepTask,
  HttpRequestStepTask,
  SendEmailStepTask,
} from '@xtr-dev/payload-automation/server'

const seedWorkflows: SeedWorkflow[] = [
  {
    slug: 'template-user-onboarding',
    name: 'Template: User Onboarding',
    description: 'Welcome email and profile for new users',
    triggers: [
      {
        type: 'collection-hook',
        parameters: { collectionSlug: 'users', hook: 'afterChange' },
        condition: 'trigger.operation = "create"',
      },
    ],
    steps: [
      {
        name: 'Send Welcome Email',
        slug: 'welcome-email',
        type: 'send-email',
        input: {
          to: '{{trigger.doc.email}}',
          subject: 'Welcome!',
          text: '{{"Thanks for joining, " & trigger.doc.email}}',
        },
      },
      {
        name: 'Create Profile',
        slug: 'create-profile',
        type: 'create-document',
        input: {
          collectionSlug: 'profiles',
          data: { user: '{{trigger.doc.id}}' },
        },
      },
      {
        name: 'Notify Admin',
        slug: 'notify-admin',
        type: 'http-request-step',
        dependencies: ['welcome-email', 'create-profile'],
        input: {
          url: 'https://api.example.com/notify',
          method: 'POST',
          body: { profileId: '{{steps.`create-profile`.output.id}}' },
        },
      },
    ],
  },
]

export default buildConfig({
  // ...
  plugins: [
    workflowsPlugin({
      collectionTriggers: { users: { afterChange: true } },
      steps: [CreateDocumentStepTask, HttpRequestStepTask, SendEmailStepTask],
      seedWorkflows,
    }),
  ],
})
```

## Format

```typescript
type SeedWorkflow = {
  slug: string          // Unique, stable identifier used to detect an existing seed
  name: string
  description?: string
  triggers: Array<{
    type: string        // 'collection-hook' | 'global-hook' | 'scheduled' | 'webhook' | 'manual'
    parameters?: Record<string, any>
    condition?: string  // Bare JSONata, no {{ }}
  }>
  steps: Array<{
    name: string
    slug?: string       // Defaults to the slugified name; unique within the workflow
    type: string        // A registered task slug, e.g. 'http-request-step'
    input?: Record<string, any>
    dependencies?: string[]  // Step slugs
    condition?: string  // Bare JSONata, no {{ }}
    retryOnFailure?: boolean // Retry this step with its own settings below (default false)
    maxRetries?: number      // Retries after the first attempt (default 3)
    retryDelay?: number      // Milliseconds before each retry (default 1000)
  }>
  errorHandling?: 'stop' | 'continue' | 'retry' // Default 'stop'
  maxRetries?: number   // Retries per step with errorHandling 'retry' (default 3)
  retryDelay?: number   // Milliseconds before each retry with errorHandling 'retry' (default 1000)
  timeout?: number      // Maximum run duration in milliseconds, 0 for no limit (default 300000)
  discardRunWhen?: string // Bare JSONata; a finished run for which it is true is not stored (default: keep every run)
  runAs?: 'system' | 'trigger-user' // Whose access the steps act with (default 'system': full access)
}
```

The retry and timeout settings work as described in [retries-and-timeout.md](./retries-and-timeout.md). `discardRunWhen` is described under [Keeping idle runs out of the history](./runs.md#keeping-idle-runs-out-of-the-history).

`runAs` is described in [run-as.md](./run-as.md). A seeded workflow runs as `system` unless it declares `'trigger-user'`, which makes its steps act with the access of the user whose request fired the trigger. `'author'` is not available: a seeded workflow is saved by the plugin, so it has no author, and the definition is rejected with a `Failed to seed workflow` error. `'trigger-user'` together with a scheduled or webhook trigger is rejected the same way.

Trigger `parameters` by type:

| Type | Parameters |
|------|------------|
| `collection-hook` | `collectionSlug`, `hook` |
| `global-hook` | `globalSlug`, `hook` (one of the global hooks: `afterChange`, `afterRead`, `beforeValidate`, `beforeChange`, `beforeRead`, `beforeOperation`; a collection-only hook skips the workflow and logs `Failed to seed workflow`) |
| `scheduled` | `schedule` (cron expression), optional `timezone` (IANA name such as `Europe/Amsterdam`; default: the server's timezone). An invalid schedule or timezone skips the workflow and logs `Failed to seed workflow` |
| `webhook` | `webhookPath`, `webhookSecret` |
| `manual` | none |

The collection or global a trigger listens to must be listed in the plugin options `collectionTriggers` / `globalTriggers`. A slug that is not listed there fails the seed with `Failed to seed workflow` and an error that names the slug and the option to add it to; no trigger or step is written. A hook that is not registered for a listed slug is accepted, but the trigger never fires.

Step `input` values follow the README's [expression rules](../README.md#expressions): a string is evaluated only when the whole value is wrapped in `{{ }}`, and step outputs are referenced by slug (backtick-quoted when it contains a hyphen).

## Troubleshooting

- **A seed was not created:** look for `Failed to seed workflow` in the logs (set `PAYLOAD_AUTOMATION_LOG_LEVEL=info` to also see `Seeded workflow: ...`). A unique-constraint error on `slug` means a workflow with that slug already exists.
- **Changes are not applied:** changes are applied on the next startup. If they are not, look for `Failed to seed workflow` in the logs; a failed update leaves the stored workflow as it was.
- **`Steps "A" and "B" both resolve to the slug "x"`:** give one of the two steps an explicit `slug`. Expressions and `dependencies` refer to a step by its slug, so the seeder does not pick one for you.
- **A step fails with `depends on non-existent step`:** `dependencies` must list step slugs, not names.
