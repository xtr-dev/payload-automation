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

It is for projects that would otherwise write a separate hook for each such automation.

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

## Installation

```bash
pnpm add @xtr-dev/payload-automation
```

### Requirements

- Payload `^3.79.1`, with `react` `^19.0.0` and (for the admin panel) `@payloadcms/ui` `^3.79.1`. The plugin does not depend on Next.js itself.
- Node.js `^22.23.5`, `^24.22.3` or `>=26.13.1`: Node.js 22 from 22.23.5, Node.js 24 from 24.22.3, or 26.13.1 and newer. This is what Payload 3.94 to 3.96 need, and it is stricter than what Payload 3.79.1 to 3.93 need themselves: a project on such a Payload and on Node.js 20 satisfies Payload, and still gets an engines warning from the plugin on install (an error with `engine-strict`).
- The plugin's tests run on Payload 3.96.0 only. Payload 3.79.1 to 3.95 are accepted by the peer range and not tested.
- Any Payload database adapter: MongoDB, Postgres (no extension needed) or SQLite. On a database without transactions a workflow can run for an operation that fails afterwards; see [Transactions](https://github.com/xtr-dev/payload-automation/blob/main/docs/triggers.md#transactions).
- No environment variables are required.

## Quick start

This sends an email when a user is created and stores a record of the run. It assumes an auth collection with the slug `users`; the plugin works with any collection.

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

Add `seedWorkflows: [welcomeEmail]` to the plugin options. On Postgres or SQLite, create the tables with `pnpm payload migrate:create automation` and `pnpm payload migrate` (schema push in development does this for you), then run `pnpm payload generate:importmap`.

Create a user, then open **Automation > Workflow Runs** in the admin panel. The run has status **Completed**, and under **Step Results** the step `send-email` shows its input, for `ada@example.com`: `{ "to": "ada@example.com", "subject": "Welcome!", "text": "Thanks for joining, ada@example.com" }`. No job runner is needed: by default the steps run inside the request that created the user.

[Getting started](https://github.com/xtr-dev/payload-automation/blob/main/docs/getting-started.md) walks through the same workflow step by step, builds it by hand in the admin panel, and adds a second step.

## Documentation

The full manual is at **[plugins.xtr.dev/automation](https://plugins.xtr.dev/automation/)**. Its pages are also in [`docs/`](https://github.com/xtr-dev/payload-automation/blob/main/docs):

- [Concepts](https://github.com/xtr-dev/payload-automation/blob/main/docs/concepts.md): workflows, trigger and step documents, runs, inline and queued execution, duplicating
- [Security](https://github.com/xtr-dev/payload-automation/blob/main/docs/security.md): what a run stores, whose access steps use, credentials, internal addresses
- [Triggers](https://github.com/xtr-dev/payload-automation/blob/main/docs/triggers.md): hooks, webhooks, schedules, starts from code, workflows that start workflows, transactions
- [Expressions](https://github.com/xtr-dev/payload-automation/blob/main/docs/expressions.md): JSONata in conditions and step inputs, relationship fields
- [Steps](https://github.com/xtr-dev/payload-automation/blob/main/docs/steps.md): built-in step types, custom steps, order and failure
- [Runs](https://github.com/xtr-dev/payload-automation/blob/main/docs/runs.md): statuses, reading results, discarding, cancelling and retrying runs
- [Plugin options](https://github.com/xtr-dev/payload-automation/blob/main/docs/options.md) and [function reference](https://github.com/xtr-dev/payload-automation/blob/main/docs/api.md)
- [Run As](https://github.com/xtr-dev/payload-automation/blob/main/docs/run-as.md): access to the automation collections and whose access steps act with
- [Limits and troubleshooting](https://github.com/xtr-dev/payload-automation/blob/main/docs/troubleshooting.md)
- In depth: [seeding workflows](https://github.com/xtr-dev/payload-automation/blob/main/docs/SEEDING_WORKFLOWS.md), [field policy](https://github.com/xtr-dev/payload-automation/blob/main/docs/field-policy.md), [transactions](https://github.com/xtr-dev/payload-automation/blob/main/docs/transactions.md), [scheduled triggers](https://github.com/xtr-dev/payload-automation/blob/main/docs/scheduled-triggers.md), [retries and timeout](https://github.com/xtr-dev/payload-automation/blob/main/docs/retries-and-timeout.md), [HTTP request step](https://github.com/xtr-dev/payload-automation/blob/main/docs/http-request-step.md)

## Works with

- [`@xtr-dev/payload-mailing`](https://plugins.xtr.dev/mailing/): add its [`ScheduleEmailTask`](https://github.com/xtr-dev/payload-mailing/blob/main/docs/schedule-email-task.md) to `steps`, and a workflow can send an email through that plugin as one of its steps.
- [`@xtr-dev/payload-notifications`](https://plugins.xtr.dev/notifications/): a workflow creates or reads notifications with the create-document and read-document steps. In [Kiln](https://kiln.xtr.dev/showcase#automation) a workflow sends a member a notification when their booking is paid ([`src/seed/automation.ts`](https://github.com/xtr-dev/payload-showcase/blob/main/src/seed/automation.ts)).
- [`@xtr-dev/payload-tx`](https://plugins.xtr.dev/tx/) is installed with this plugin and handles its database transactions.

All xtr-dev plugins are listed on [plugins.xtr.dev](https://plugins.xtr.dev/).

## Live demo

[Kiln](https://kiln.xtr.dev/) is a demo site for a made-up ceramics studio, built on Payload with this plugin and five other xtr-dev plugins. It runs seven workflows: they write paid bookings and shop orders to a studio log, page a technician when a kiln temperature webhook reports 1250 °C or more, mail the admins a report every morning at 07:00 and cancel shop orders left unpaid for 30 minutes.

The studio log and a button that starts the digest workflow are on [/showcase#automation](https://kiln.xtr.dev/showcase#automation), and the run history is on [/showcase/automation](https://kiln.xtr.dev/showcase/automation). The workflows are defined in [`src/seed/automation.ts`](https://github.com/xtr-dev/payload-showcase/blob/main/src/seed/automation.ts) and the plugin is configured in [`src/plugins/automation.ts`](https://github.com/xtr-dev/payload-showcase/blob/main/src/plugins/automation.ts).

## Limits

- It is not a visual flow builder. Workflows are edited as Payload forms and JSON.
- It has no loops, and no branching beyond per-step conditions and dependencies.
- It does not replace a hook that must change or reject the operation. A workflow can do neither.
- More limits and known problems are listed in [Limits and troubleshooting](https://github.com/xtr-dev/payload-automation/blob/main/docs/troubleshooting.md).

## Upgrading

[UPGRADING.md](https://github.com/xtr-dev/payload-automation/blob/main/UPGRADING.md) lists what changes between versions, with migrations; the [CHANGELOG](https://github.com/xtr-dev/payload-automation/blob/main/CHANGELOG.md) has every release. Commands and architecture notes for contributors are in [CLAUDE.md](https://github.com/xtr-dev/payload-automation/blob/main/CLAUDE.md).

## License

MIT
