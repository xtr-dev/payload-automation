// Runs with the old version installed: stores triggers of every type, steps, workflows
// (published, disabled, a draft, and the read-only one the plugin seeds at startup) and
// runs in every final status, and records them as the old version reads them.
import { cancelWorkflowRun, triggerWorkflowById } from '@xtr-dev/payload-automation/server'

import { snapshotOf } from './shared.mjs'

export const COLLECTIONS = ['automation-triggers', 'automation-steps', 'workflows', 'workflow-runs']

/** The runs of a workflow, oldest first. */
export const runsOf = async (payload, workflowId) =>
  (await payload.find({ collection: 'workflow-runs', depth: 0, limit: 100, sort: 'createdAt', where: { workflow: { equals: workflowId } } })).docs

export default async ({ payload, state }) => {
  const trigger = (data) => payload.create({ collection: 'automation-triggers', data })
  const step = (data) => payload.create({ collection: 'automation-steps', data })

  const manual = await trigger({ name: 'Manual start', type: 'manual', description: 'Started from code' })
  const webhook = await trigger({ name: 'Order paid webhook', type: 'webhook', webhookPath: 'order-paid', webhookSecret: 'upgrade-test-webhook-secret-0123456789' })
  const scheduled = await trigger({ name: 'Every new year', type: 'scheduled', schedule: '0 0 1 1 *', timezone: 'Europe/Amsterdam' })
  const globalHook = await trigger({ name: 'Settings changed', type: 'global-hook', conditionDescription: 'Any change', globalSlug: 'settings', hook: 'afterChange' })
  const postUpdated = await trigger({ name: 'Post updated', type: 'collection-hook', collectionSlug: 'posts', condition: 'trigger.operation = "update"', hook: 'afterChange' })

  const echo = await step({ name: 'Echo', type: 'echo-step', color: '#10b981', config: { greeting: 'hello', nested: { list: [1, 2, 3] } }, description: 'Returns its input', icon: 'repeat' })
  const echoAgain = await step({ name: 'Echo again', type: 'echo-step', config: { previous: '{{steps.echo.output.received.greeting}}' } })
  const fail = await step({ name: 'Fail', type: 'fail-step', maxRetries: 1, retryDelay: 10, retryOnFailure: false })

  // A workflow with every optional setting, two steps of which the second waits for the
  // first, and three triggers.
  const report = await payload.create({
    collection: 'workflows',
    data: {
      name: 'Report', slug: 'report', _status: 'published', description: 'Two steps, the second depends on the first', enabled: true,
      errorHandling: 'continue', maxRetries: 2, retryDelay: 50, timeout: 60000,
      steps: [
        { slug: 'echo', step: echo.id, stepName: 'First echo', inputOverrides: { greeting: 'overridden' } },
        { slug: 'echo-again', condition: 'true', dependencies: [{ slug: 'echo' }], step: echoAgain.id },
      ],
      triggers: [manual.id, webhook.id, scheduled.id],
    },
  })
  // A workflow whose only step fails, one that is switched off, and one that is still a draft.
  const failing = await payload.create({
    collection: 'workflows',
    data: { name: 'Always fails', slug: 'always-fails', _status: 'published', steps: [{ slug: 'fail', step: fail.id }], triggers: [manual.id] },
  })
  await payload.create({
    collection: 'workflows',
    data: { name: 'Switched off', slug: 'switched-off', _status: 'published', enabled: false, steps: [{ slug: 'echo', step: echo.id }], triggers: [globalHook.id, postUpdated.id] },
  })
  await payload.create({ collection: 'workflows', data: { name: 'Draft', slug: 'draft', _status: 'draft', steps: [{ slug: 'echo', step: echo.id }], triggers: [manual.id] }, draft: true })

  // Runs: two completed ones (a manual start and the seeded workflow's collection hook),
  // a failed one and a cancelled one.
  await triggerWorkflowById(payload, report.id, 'manual', { reason: 'seeded by the old version' })
  await triggerWorkflowById(payload, failing.id, 'manual', {})
  const post = await payload.create({ collection: 'posts', data: { title: 'Written by the old version' } })
  const [audit] = (await payload.find({ collection: 'workflows', depth: 0, where: { slug: { equals: 'audit-new-posts' } } })).docs
  const waiting = await payload.create({
    collection: 'workflow-runs',
    data: { startedAt: '2026-06-01T10:00:00.000Z', status: 'pending', triggerData: { reason: 'never started' }, triggeredBy: 'system', workflow: report.id },
  })
  const cancelled = await cancelWorkflowRun(payload, waiting.id)
  if (cancelled.status !== 'cancelled') {
    throw new Error(`The pending run was not cancelled: ${JSON.stringify(cancelled)}`)
  }

  state.snapshot = await snapshotOf(payload, COLLECTIONS)
  state.ids = { audit: audit.id, failing: failing.id, post: post.id, report: report.id }
  const statuses = state.snapshot['workflow-runs'].map((run) => run.status).sort()
  if (statuses.join() !== 'cancelled,completed,completed,failed') {
    throw new Error(`The seed expected runs that are cancelled, completed (2) and failed, and got: ${statuses.join()}`)
  }
  const auditEntries = await payload.count({ collection: 'audit-log' })
  if (auditEntries.totalDocs !== 1) {
    throw new Error(`The seeded workflow wrote ${auditEntries.totalDocs} audit entries for the new post, expected 1`)
  }
  console.log(`Seeded ${COLLECTIONS.map((collection) => `${state.snapshot[collection].length} ${collection}`).join(', ')}`)
}
