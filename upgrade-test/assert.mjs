// Runs with the build installed, on the database the old version filled. It runs twice;
// the second time (`run` is 2) it only reads.
import assert from 'node:assert/strict'

import { retryWorkflowRun, triggerWorkflowById } from '@xtr-dev/payload-automation/server'

import { COLLECTIONS, runsOf } from './seed.mjs'
import { assertSnapshotUnchanged } from './shared.mjs'

export default async ({ payload, run, state }) => {
  const { audit, failing, report } = state.ids
  if (run !== 1) {
    // What the first run wrote is still there, and the documents it left alone still
    // read as the old version read them.
    assert.equal((await payload.findByID({ id: state.created.workflow, collection: 'workflows', depth: 0 })).name, 'Made after the upgrade')
    assert.equal((await payload.findByID({ id: state.created.retry, collection: 'workflow-runs', depth: 0 })).status, 'failed')
    await assertSnapshotUnchanged(payload, { 'workflow-runs': state.snapshot['workflow-runs'] })
    return
  }
  // Every document of the old version reads as that version read it. Starting Payload
  // with the build has run the seeder again, which must have left its workflow alone.
  const count = await assertSnapshotUnchanged(payload, state.snapshot)
  assert.equal(count, COLLECTIONS.reduce((total, collection) => total + state.snapshot[collection].length, 0))
  console.log(`${count} documents of the old version read the same with the build`)
  assert.equal((await payload.find({ collection: 'workflows', where: { slug: { equals: 'audit-new-posts' } } })).totalDocs, 1)

  // The workflows of the old version run with the build: the seeded one on a new post,
  // the manual one from code, with the output of its first step reaching the second.
  const post = await payload.create({ collection: 'posts', data: { title: 'Written after the upgrade' } })
  const auditRuns = await runsOf(payload, audit)
  assert.deepEqual(auditRuns.map((candidate) => candidate.status), ['completed', 'completed'])
  const { docs: entries } = await payload.find({ collection: 'audit-log', depth: 0, where: { post: { equals: post.id } } })
  assert.deepEqual(entries.map((entry) => entry.message), ['Post created: Written after the upgrade'])

  const started = await triggerWorkflowById(payload, report, 'manual', { reason: 'after the upgrade' })
  assert.equal(started.status, 'triggered', JSON.stringify(started))
  const reportRun = await payload.findByID({ id: started.runId, collection: 'workflow-runs', depth: 0 })
  assert.equal(reportRun.status, 'completed')
  assert.deepEqual(reportRun.stepResults.map((result) => [result.slug, result.status]), [['echo', 'succeeded'], ['echo-again', 'succeeded']])
  assert.equal(reportRun.stepResults[1].output.received.previous, 'overridden')

  // A failed run of the old version can be retried, which stores a new run.
  const [failedRun] = await runsOf(payload, failing)
  const retry = await retryWorkflowRun(payload, failedRun.id)
  assert.equal(retry.status, 'failed')
  assert.notEqual(String(retry.id), String(failedRun.id))

  // A write of each kind to the plugin's collections.
  const trigger = await payload.create({ collection: 'automation-triggers', data: { name: 'New webhook', type: 'webhook', webhookPath: 'after-upgrade', webhookSecret: 'another-upgrade-test-secret-0123456789' } })
  const step = await payload.create({ collection: 'automation-steps', data: { name: 'New echo', type: 'echo-step' } })
  const workflow = await payload.create({
    collection: 'workflows',
    data: { name: 'Made after the upgrade', slug: 'made-after-the-upgrade', _status: 'published', steps: [{ slug: 'echo', step: step.id }], triggers: [trigger.id] },
  })
  const oldWorkflow = state.snapshot.workflows.find((candidate) => candidate.slug === 'switched-off')
  assert.equal((await payload.update({ id: oldWorkflow.id, collection: 'workflows', data: { description: 'Changed after the upgrade', enabled: true } })).enabled, true)
  const oldTrigger = state.snapshot['automation-triggers'].find((candidate) => candidate.type === 'scheduled')
  assert.equal((await payload.update({ id: oldTrigger.id, collection: 'automation-triggers', data: { schedule: '0 0 2 1 *' } })).schedule, '0 0 2 1 *')
  const oldDraft = state.snapshot.workflows.find((candidate) => candidate.slug === 'draft')
  await payload.delete({ id: oldDraft.id, collection: 'workflows' })
  const cancelledRun = state.snapshot['workflow-runs'].find((candidate) => candidate.status === 'cancelled')
  await payload.delete({ id: cancelledRun.id, collection: 'workflow-runs' })
  state.snapshot['workflow-runs'] = state.snapshot['workflow-runs'].filter((candidate) => candidate.id !== cancelledRun.id)
  state.created = { retry: retry.id, workflow: workflow.id }
}
