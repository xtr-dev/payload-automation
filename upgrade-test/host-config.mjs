// How the host of the upgrade test adds the plugin to its Payload config. Both the old
// version and the build load this file, so it uses only what both export.
import { CreateDocumentStepTask, workflowsPlugin } from '@xtr-dev/payload-automation/server'

/** A step of the host's own that succeeds and returns its input. */
const echoTask = {
  slug: 'echo-step',
  handler: ({ input }) => Promise.resolve({ output: { received: input ?? null }, state: 'succeeded' }),
  label: 'Echo',
}

/** A step of the host's own that always fails, for runs that end as failed. */
const failTask = {
  slug: 'fail-step',
  handler: () => Promise.resolve({ errorMessage: 'This step always fails', state: 'failed' }),
  label: 'Fail',
}

/** A workflow the plugin creates at startup and keeps read-only. */
const auditNewPosts = {
  slug: 'audit-new-posts',
  name: 'Audit new posts',
  description: 'Writes an audit log entry for every new post',
  steps: [
    {
      name: 'Write audit entry',
      slug: 'write-audit-entry',
      type: 'create-document',
      input: { collectionSlug: 'audit-log', data: { message: '{{"Post created: " & trigger.doc.title}}', post: '{{trigger.doc.id}}' } },
    },
  ],
  triggers: [
    { type: 'collection-hook', condition: 'trigger.operation = "create"', parameters: { collectionSlug: 'posts', hook: 'afterChange' } },
  ],
}

export default () => ({
  collections: [
    { slug: 'users', auth: true, fields: [] },
    { slug: 'posts', fields: [{ name: 'title', type: 'text' }] },
    {
      slug: 'audit-log',
      fields: [
        { name: 'post', type: 'relationship', relationTo: 'posts' },
        { name: 'message', type: 'textarea' },
      ],
    },
  ],
  globals: [{ slug: 'settings', fields: [{ name: 'siteName', type: 'text' }] }],
  plugins: [
    workflowsPlugin({
      collectionTriggers: { posts: { afterChange: true } },
      globalTriggers: { settings: true },
      seedWorkflows: [auditNewPosts],
      steps: [CreateDocumentStepTask, echoTask, failTask],
    }),
  ],
})
