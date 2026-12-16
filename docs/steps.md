# Steps

The built-in step types, writing your own, and the order in which a workflow's steps run.

## Built-in step types

Pass the ones you use in `steps`. All are exported from `@xtr-dev/payload-automation/server`.

| Step type (export) | Input | Output | Fails when |
|---|---|---|---|
| `http-request-step` (`HttpRequestStepTask`) | `url`, `method` (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`; default `GET`), `headers`, `body` (sent with POST, PUT and PATCH; an object is sent as JSON), `timeout` (ms, default 30000), `authentication` (`{ type: 'bearer', token }`, `{ type: 'basic', username, password }` or `{ type: 'apikey', headerName, headerValue }`), `failOnErrorStatus` (default `true`), `retries` (0 to 5), `retryDelay` (ms, default 1000) | `status`, `statusText`, `headers` (names in lower case), `body` (the response text), `data` (the parsed body when the response is JSON, else `null`), `duration` | The URL is missing or invalid, the address is [internal and not allowed](./security.md), the request cannot be made or times out, or **the response status is 4xx or 5xx**. With `failOnErrorStatus: false` a response never fails the step: test `steps.<slug>.output.status` in a condition |
| `create-document` (`CreateDocumentStepTask`) | `collectionSlug`, `data`, `draft`, `locale` | `id`, `doc` | Input is missing, or Payload refuses (validation, access) |
| `read-document` (`ReadDocumentStepTask`) | `collectionSlug`, and `id` or `where`; `limit` (default 10), `sort`, `locale`, `depth` | `docs` (always a list), `doc` (the document with that `id`, or the first match, or `null`), `totalDocs` | `collectionSlug` is missing, the `id` does not exist, [is empty or is not an ID](#when-the-id-input-is-empty), or access is denied. No match for `where` is not a failure |
| `update-document` (`UpdateDocumentStepTask`) | `collectionSlug`, `id`, `data`, `draft`, `locale` | `id`, `doc` | Input is missing, the `id` [is empty or is not an ID](#when-the-id-input-is-empty), or Payload refuses |
| `delete-document` (`DeleteDocumentStepTask`) | `collectionSlug`, and `id` or `where` (at most 1000 matches) | `deletedCount`, `doc` (the deleted document; a list with `where`) | Neither `id` nor `where` is given, the `id` [is empty or is not an ID](#when-the-id-input-is-empty), or Payload refuses |
| `send-email` (`SendEmailStepTask`) | `to`, `subject`, `text` or `html`, `from`, `cc`, `bcc` (lists) | `messageId`, `response` | `to`, `subject` or the content is missing, or Payload's email adapter throws |

Only `http-request-step` has the `-step` suffix. A failed HTTP step's `error` is the reason: `HTTP 503 Service Unavailable`, `Request timeout after 30000ms`, `Network error: connect ECONNREFUSED …`, `Request refused: …`. Its `retries` re-send the request inside one attempt of the step: after network errors and timeouts, and after 408, 429 and 5xx responses unless `failOnErrorStatus` is `false`. Details: [http-request-step.md](./http-request-step.md).

### When the `id` input is empty

The `id` of `read-document`, `update-document` and `delete-document` is an ID, a document, or a [relationship value](./expressions.md#relationship-fields). When a step has an `id` and its expression evaluates to nothing, for example `{{trigger.doc.author}}` on a document without an author, the step fails with `Input "id" is empty: its expression evaluated to no value, so there is no document to act on`. It does not fall back to `where`.

A value that holds no ID, such as a list or an object without an `id`, fails the step with a message that says what it got: `Input "id" is not a document ID: got an object without an "id". Pass an ID, a document or a relationship value`. Both failures happen before the step's task runs, so the step's retry policy does not apply.

To read or delete by `where`, leave `id` out of the step.

## Custom step types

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

Pass it as `workflowsPlugin({ steps: [SlackMessageStep] })`. The plugin registers it in `jobs.tasks`; do not add it there yourself. A step fails when its handler throws or returns `{ state: 'failed', errorMessage }`; the message becomes the step's `error`.

A handler that reads or writes documents acts with full access, whatever the workflow's Run as setting, unless it spreads the `access` that `getRunAs` returns into its Local API calls. This handler reads an example `orders` collection with the access the workflow runs as:

```typescript
import { getRunAs } from '@xtr-dev/payload-automation/server'

handler: async ({ req }) => {
  const { access } = getRunAs(req) // { overrideAccess, user, req }
  const { docs } = await req.payload.find({ collection: 'orders', ...access })
  return { state: 'succeeded', output: { docs } }
},
```

`access` also carries the step's `req`. Pass that request to every Local API call a handler makes, with `...access` or as `req`: it is how the plugin knows that an operation was made by a step, which the [loop guard](./triggers.md#workflows-that-start-workflows) depends on.

## Order and failure

Workflow steps without `dependencies` run in parallel, whatever their position in the list. `dependencies` lists the slugs of the workflow steps a step waits for; it starts when all of them are done. Slugs must be unique within a workflow and are compared exactly, and a dependency on an unknown slug or a cycle fails the run.

When a step fails, the workflow's `errorHandling` decides: `stop` (default) fails the run; `continue` runs the steps that do not depend on the failed one, records its dependents as `skipped`, and ends the run as `completed`; `retry` first retries every failing step (by default 3 times, 1 s apart) and then fails the run.

Under `continue`, a dependent step with a `condition` of its own is not skipped: its condition decides whether it runs. That is what lets a step with the condition `steps.<slug>.state = "failed"` handle the failure of the step it depends on. It also means that a dependent step whose condition is about something else, such as `trigger.doc.total > 100`, runs after its dependency failed, without that step's output. Add `and steps.<slug>.state = "succeeded"` to such a condition.

A step document can carry its own retry settings (`retryOnFailure`, `maxRetries`, `retryDelay`), and a workflow's `timeout` (default 300000 ms) limits the whole run. All rules: [retries-and-timeout.md](./retries-and-timeout.md).
