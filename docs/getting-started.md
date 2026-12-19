# Getting started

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

With the default settings you need no `jobs` configuration and no job runner: steps run inside the request that triggered them. If your config has a `jobs` key of its own (for example for `autoRun`), the plugin adds its tasks to it and keeps your settings; a `tasks` array is not needed.

**3. Create the database tables** (Postgres and SQLite; MongoDB needs nothing). The plugin adds four collections, and four fields on `payload-jobs`, the collection of Payload's job queue.

Run `pnpm payload migrate:create automation`, then `pnpm payload migrate`. In development with schema push (the default of the SQL adapters outside production) Payload creates the tables on the next start and you can skip both.

Then run `pnpm payload generate:importmap`, because the admin panel loads four components from the plugin, and `pnpm payload generate:types` if you use generated types.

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

The strings in `condition` and `input` are [JSONata](https://docs.jsonata.org) expressions, in which `=` compares and `&` joins strings. A step input is evaluated only when the whole string is wrapped in `{{ }}`; a condition is written bare. More in [Expressions](./expressions.md).

Add the workflow to the options from step 2: `workflowsPlugin({ /* as above */ seedWorkflows: [welcomeEmail] })`. The trigger's collection and hook must be listed in `collectionTriggers`; otherwise seeding fails at startup with `Failed to seed workflow` in the log.

**5. Trigger it and look at the run.** Start the app and create a user (admin panel, REST or `payload.create`). Then open the group **Automation** in the admin panel. **Workflows** lists "Send welcome email", marked read-only because it comes from code.

**Workflow Runs** has one row with status **Completed**; open it to see the trigger data (the new user) and, under **Step Results**, the step `send-email` with status `succeeded`, its output, and its input: for a user with the address `ada@example.com`, `{ "to": "ada@example.com", "subject": "Welcome!", "text": "Thanks for joining, ada@example.com" }`.

Without an email adapter Payload logs `Email attempted without being configured` and the step still succeeds; configure [Payload email](https://payloadcms.com/docs/email/overview) to send the email. The call that created the user returned only after the workflow had finished: by default a workflow runs inside the operation that triggers it.

To build the same workflow by hand, create three documents:

- In **Automation Triggers**, a trigger with type Collection Hook, collection `users`, hook After Create/Update, and under **Condition** the expression `trigger.operation = "create"`.
- In **Automation Steps**, a step with type `send-email`, and in **Config** the `input` object above as JSON. **Config** is what the seed format calls `input`.
- A **Workflow** that selects the trigger and, under **Steps**, the step document with the **Slug** `send-email`.

The one difference is whose access it uses: this workflow runs as you, its author, and the seeded one as `system` (see [Security](./security.md)).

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
