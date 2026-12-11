# Field policy: keeping fields out of runs

The `fieldPolicy` plugin option decides which fields of your documents workflows may see and store. The [README](../README.md#security) has the summary; this page has the rules.

The terms *workflow*, *workflow step*, *run* and *job* are defined in the [README](../README.md#concepts).

The examples on this page use a shop that is not part of the plugin: an `orders` collection (fields `number`, `status`, `total`, `accessToken`, a `customer` relationship and an `items` array with `sku` and `quantity`), a `customers` collection (fields `email`, `vatNumber` and a `billing` group with `iban`), a `payments` collection with an `order` relationship, and a `settings` global with an `apiSecret` field.

## Why a policy is needed

A hook or a document step hands the workflow documents as the Local API reads them: every field, including ones the collection hides from its own readers, such as a token with `access: { read: () => false }`. Without a policy the run stores those documents, where everyone who may read `workflow-runs` sees them, and an expression can copy any field into another document.

Only auth secrets are removed without a policy: the keys `hash`, `salt`, `password`, `resetPasswordToken`, `resetPasswordExpiration`, `_verificationToken`, `apiKey` and `apiKeyIndex` are dropped from stored runs, step inputs and step outputs at any depth, and the session token keys `token` and `refreshToken` are dropped from stored trigger data outside the document. This works on object keys: a scalar that an expression picks out by name (`{{trigger.previousDoc.hash}}`) is stored like any value.

One exception, which concerns what a step receives and not what is stored: a key from that list that the workflow's author wrote into the step's own configuration, such as `authentication.password` on an HTTP step or `data.password` on a `create-document` step, reaches the step's handler with its value. The stored input (on the run, in `context`, on the job in `payload-jobs`) and the input later steps read as `steps.<slug>.input` have `[redacted]` under that key. The exception covers the keys the configuration spells out and nothing below an expression: in `{ password: '{{trigger.previousDoc}}' }` the handler gets the document under `password`, without its `hash` and `salt`, and the stored input has `password: '[redacted]'`. Credentials of HTTP requests are replaced in stored inputs in the same way, see [Credentials in stored runs](./http-request-step.md#credentials-in-stored-runs).

## Rules

`fieldPolicy` gives a collection or global one of two rules:

```typescript
import { workflowsPlugin } from '@xtr-dev/payload-automation/server'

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
    // Also hide denied and hidden fields from conditions and step inputs.
    hideFromExpressions: true,
  },
})
```

**Which rule to use.** An allowlist for a collection that holds secrets: a field added to it later is hidden until you list it, and no expression can read an unlisted field in any execution mode. A denylist for the odd field in a collection that is otherwise fine to show: everything else keeps working without a list to maintain.

> **A denylist alone does not stop expressions.** With `execution.mode: 'inline'` and without `hideFromExpressions: true`, a condition or step input can still read a denied field of the trigger document by naming it, `{{trigger.doc.accessToken}}`. That value is then an ordinary step input and is stored as one. Set `hideFromExpressions: true` whenever you use a denylist or `hiddenFields`.

| | `{ allow: [...] }` | `{ deny: [...] }` |
|---|---|---|
| Fields workflows see | The listed ones, plus `id`, `createdAt`, `updatedAt` and, on a collection with drafts, `_status` (in array rows and blocks: `id` and `blockType`). Everything else is absent: the key is not there. | All but the listed ones. |
| Stored runs, step inputs that copy a document, step outputs, job logs | Unlisted fields are absent. | Listed fields are absent. |
| The values that conditions and step inputs see during a run | Unlisted fields are absent, always. | Without `hideFromExpressions`: present in inline mode (see the warning above). In `queue` mode and in a run started by `retryWorkflowRun`, steps read the stored trigger data and never see them. With `hideFromExpressions: true`: absent. |

- Paths use dot notation. A path through an array or blocks field applies to every row (`items.sku`); a path to a group, array, blocks field or named tab covers everything below it. Array indexes are not supported.
- A collection has one rule. `{ allow, deny }` on the same slug is rejected with an error when the config is built. Collections and globals without a rule are not touched.
- `hiddenFields: true` adds, for every collection and global, the fields with `hidden: true` and the fields with an `access.read` function. The function is not called: a run is read by other people than the one who triggered it, so a field with read access control is left out for everybody. It wins over an allowlist that names such a field (a warning at startup says so). The default is `false`.
- `hideFromExpressions: true` removes denied and hidden fields from the values that conditions and step inputs see. Allowlists do not need it. The default is `false`.
- A slug in `fieldPolicy` that does not exist in the config is reported as a warning at startup.

## Where a rule applies

A rule belongs to the collection, not to the place a document enters the workflow. The plugin follows the Payload config from the document it is given into every document populated inside it, through relationship, upload and join fields (single, `hasMany` and polymorphic; inside groups, arrays, blocks, tabs and localized fields; and uploads, relationships and internal links embedded in rich text), to any depth, and applies each collection's own rule to each document it finds. A `read-document` step on `payments` with `depth: 1` therefore returns the payment's order without the fields the `orders` rule removes.

A path can also be written through a relationship field: `customer.email` in the rule of `orders`. It applies to the customer when the order holds the populated document instead of an id, and it applies in addition to the `customers` rule, never instead of it:

```typescript
fieldPolicy: {
  collections: {
    orders: { allow: ['number', 'customer.email'] },
    customers: { deny: ['email'] },
  },
}
```

Here `trigger.doc.customer` of an order keeps only its `id`: the `orders` rule narrows the populated customer to `email`, and the `customers` rule then removes `email`. With `orders: { allow: ['number', 'customer'] }` the populated customer keeps every field the `customers` rule leaves. Under an allowlist a populated document narrowed this way keeps its `id` but not `createdAt`, `updatedAt` or `_status`, unless the path lists them. A path through a relationship has no effect on a customer the workflow reaches another way (a `read-document` step on `customers`, a relationship from another collection); to hide a field of a customer everywhere, put it in the `customers` rule.

| Where | What is cleaned |
|---|---|
| Collection and global hook triggers | The hook arguments `doc`, `previousDoc`, `originalDoc`, `data` and `args.data`, and the `result` of an `afterOperation` hook (the document itself, or `result.docs`, `result.doc` and `result.user`), in the run's `triggerData`, `inputs` and `context` fields. |
| The acting user of a hook trigger | `trigger.req.user`, by the rule of the user's auth collection. |
| Step inputs | A document, or part of one, that an expression copies as a whole (`{{trigger.doc}}`, `{{trigger.doc.order}}`, `{{trigger}}`). The same holds for the run's `stepResults`, the job in `payload-jobs`, and the extra logging of the `debug` plugin option. |
| Step outputs | For a step whose input has a `collectionSlug` and whose output has `doc` or `docs` (the built-in read, create, update and delete document steps): cleaned before Payload logs the output on the job, before it is stored on the run, and before later steps see it. |
| Retried and queued runs | The policy in force when the run executes is applied again to the stored trigger data and to step outputs reused by `retryWorkflowRun`, so a run stored before the policy existed does not bring a field back. |

## Not covered

The plugin can only clean a value when it knows which collection it belongs to. It does not know that for:

- the `data` of manual, webhook and scheduled triggers, and the `{ id, email }` user that `triggerCustomWorkflow` puts in `trigger.user`;
- the output of custom steps and of the HTTP request step. A custom step that returns documents can clean them itself with `applyFieldPolicy`. Inside a task handler, where `req` is the handler's request:

  ```typescript
  import { applyFieldPolicy } from '@xtr-dev/payload-automation/server'

  const { docs } = await req.payload.find({ collection: 'orders', req })
  return { output: { orders: applyFieldPolicy(req.payload, { collection: 'orders' }, docs) }, state: 'succeeded' }
  ```

- documents inside a `json` field, and block fields inside rich text;
- a task whose handler is a module path string: its output is cleaned on the run, but Payload has already logged it on the job;
- runs stored before the policy was set. They keep what they hold until they are deleted.

The policy only decides what comes back into the workflow, not what a step may do. In a workflow that runs as `system` a step acts with full access: a `read-document` step can query on a hidden field, and an `update-document` step can write one. To limit what steps may do, let the workflow run as a user (see [Run As](./run-as.md)); the policy is then applied on top of that user's access.

## Warnings for expressions that read removed fields

An expression that reads a removed field does not fail, it gets no value. To make that visible the plugin compares the paths in step conditions, step inputs, trigger conditions and `discardRunWhen` with the policy, and warns once per workflow and path, in the server log and in the `logs` of the run that noticed it:

```text
Workflow "Shop order paid", step "notify", reads "steps.read-payment.output.doc.order.accessToken", which the field policy removes ("accessToken" is not on the allowlist of collection "orders"), so it gets no value
```

The check reads the expression text, not the data, and runs once per workflow step per process. It follows plain paths from `trigger.doc` (and `previousDoc`, `originalDoc`, `data`) and from `steps.<slug>.output.doc` / `.docs` of document steps. A field reached through a variable, a wildcard, a function or a polymorphic relationship is not noticed.

## `fieldPolicy`, `stripUserData` and the built-in secret stripping

| Mechanism | Removes | Use it when |
|---|---|---|
| Built-in, always on | Auth secrets and session tokens (the keys listed under [Why a policy is needed](#why-a-policy-is-needed)). | Nothing to configure. |
| `fieldPolicy` | Fields of your own collections and globals, by slug. | A collection holds data that readers of `workflow-runs` should not see. |
| `stripUserData: true` | Every user object outside the document being acted on (`req.user`, the `user` of a manual trigger, the `response.user` of an `afterMe` hook, the `result.user` of an `afterOperation` hook) from the run's `triggerData`, `context` and `inputs`; `triggeredBy` stores `<collection>:<id>` instead of the user's email. Step input expressions see those users as undefined; conditions still see them. | Runs should not hold personal data about who triggered them. |

`redactFields` is a denylist-only alias of `fieldPolicy`; see [UPGRADING.md](../UPGRADING.md#fieldpolicy-replaces-redactfields).
