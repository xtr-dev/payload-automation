# Expressions

Step inputs and conditions use [JSONata](https://docs.jsonata.org), a query language for JSON.

- **In a step input** (`config`, `inputOverrides`, or `input` in `seedWorkflows`), a string is evaluated only when the **whole** string is wrapped in `{{ }}`. Anything else is passed through as written. Objects and arrays are searched value by value.
- **A condition** (on a trigger document, on a workflow step, and `discardRunWhen`) is a bare expression without `{{ }}`. A trigger whose condition is false does not start the workflow, whichever way the trigger fires (a start [from code](./triggers.md#from-code) reports it as `skipped`); a workflow step whose condition is false is recorded as `skipped`.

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
| `steps.<slug>.output`, `steps.<slug>.state`, `steps.<slug>.error` | Output, state and error of an earlier workflow step, by its `slug`. `state` has the values of a step's [status](./runs.md#runs-and-statuses) |

A slug with a hyphen must be quoted with backticks, because JSONata reads `-` as minus: `` {{steps.`send-email`.output.messageId}} ``. A step is also available under its step name when that does not collide with a slug; quote a name with spaces the same way.

Besides JSONata's own functions, expressions can call `$now()` (ISO time), `$timestamp()` (milliseconds), `$uuid()`, `$default(value, fallback)`, `$coalesce(a, b, ...)`, `$json(string)`, `$stringify(value)`, `$keys(obj)`, `$values(obj)`, `$has(obj, key)`, `$id(value)` for [relationship fields](#relationship-fields), and `$env(name)`, which returns an environment variable only when its name starts with `PUBLIC_`.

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

**When an expression fails.** An expression is stopped after 5 seconds. A condition that fails or times out counts as false. A step input expression that does not parse, fails or times out fails its step before the step's task runs: the step is recorded as `failed` with an error that names the input (`The expression in input "body.id" could not be evaluated: …`), the step's retry policy does not apply, and the workflow's `errorHandling` decides what happens to the run. One that evaluates to nothing is not a failure and leaves the key out.

To pass text that starts with `{{` and ends with `}}` to a step as written, make it a JSONata string: `{{"{{name}} and {{site}}"}}`.
