import fs from 'fs'
import os from 'os'
import path from 'path'
import { createLocalReq, getPayload, type Payload, type TaskConfig } from 'payload'
import { afterEach, describe, expect, it } from 'vitest'

import type { WorkflowsPluginConfig } from '../../src/plugin/config-types.js'

import { retryWorkflowRun } from '../../src/core/retry-workflow-run.js'
import { runScheduledTriggers } from '../../src/core/scheduled-triggers.js'
import { triggerCustomWorkflow, triggerWorkflowById } from '../../src/core/trigger-custom-workflow.js'
import { warnAboutEnabledDrafts } from '../../src/core/workflow-status.js'
import { webhookEndpoint } from '../../src/plugin/webhook-endpoint.js'
import { buildTestConfig, noopTask } from './build-test-config.js'

const uniqueId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

const removeDbFile = (dbFile: string) => {
  for (const suffix of ['', '-shm', '-wal']) {
    const file = `${dbFile}${suffix}`
    if (fs.existsSync(file)) {
      fs.rmSync(file)
    }
  }
}

// The `label` input of every capture step that ran, in the order they ran.
const ranLabels: unknown[] = []
const captureTask: TaskConfig<string> = {
  slug: 'capture-step',
  label: 'Capture',
  handler: ({ input }) => {
    ranLabels.push((input as { label?: unknown }).label)
    return Promise.resolve({ output: {}, state: 'succeeded' })
  },
}

type TriggerData = Record<string, unknown> & { type: string }
type StoredRun = { error?: null | string; id: number | string; status: string }

// Only published workflows run. A draft used to run like a published
// workflow; `enabled` was the only switch.
describe('draft workflows', () => {
  let dbFile: string
  let payload: Payload

  const init = async (pluginOptions: Partial<WorkflowsPluginConfig> = {}, seedWorkflows: WorkflowsPluginConfig['seedWorkflows'] = undefined) => {
    payload = await getPayload({
      config: buildTestConfig({ dbFile, pluginOptions: { steps: [noopTask, captureTask], ...pluginOptions }, seedWorkflows }),
      key: uniqueId(),
    })
  }

  /**
   * Creates a workflow with one trigger and one capture step whose `label`
   * input is `label`. `status` is passed as `_status`; `undefined` leaves the
   * field out, as a Local API create without it does.
   */
  const createWorkflow = async (
    trigger: TriggerData,
    { label = 'published', status }: { label?: string; status?: 'draft' | 'published' } = {},
  ) => {
    const triggerDoc = await payload.create({
      collection: 'automation-triggers',
      data: { name: `trigger ${uniqueId()}`, ...trigger },
    })
    const step = await payload.create({
      collection: 'automation-steps',
      data: { name: 'capture', type: captureTask.slug },
    })
    const workflow = await payload.create({
      collection: 'workflows',
      data: {
        ...(status ? { _status: status } : {}),
        name: `workflow ${label}`,
        slug: `drafts-${uniqueId()}`,
        triggers: [triggerDoc.id],
        steps: [{ step: step.id, slug: 'capture', stepName: 'capture', inputOverrides: { label } }],
      },
    })
    return { stepId: step.id, triggerId: triggerDoc.id, workflowId: String(workflow.id) }
  }

  const publish = (workflowId: string) =>
    payload.update({ collection: 'workflows', id: workflowId, data: { _status: 'published' } })

  const unpublish = (workflowId: string) =>
    payload.update({ collection: 'workflows', id: workflowId, data: { _status: 'draft' } })

  const runsOf = async (workflowId: string) =>
    (
      await payload.find({ collection: 'workflow-runs', depth: 0, pagination: false, where: { workflow: { equals: workflowId } } })
    ).docs as unknown as StoredRun[]

  const postsAfterChange: TriggerData = { type: 'collection-hook', collectionSlug: 'posts', hook: 'afterChange' }

  afterEach(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
    ranLabels.length = 0
  })

  const newDbFile = () => {
    dbFile = path.join(os.tmpdir(), `payload-automation-drafts-${uniqueId()}.db`)
  }

  describe('started by a collection hook', () => {
    it('does not run a workflow created without a status, and runs it once it is published', async () => {
      newDbFile()
      await init()
      const { workflowId } = await createWorkflow(postsAfterChange)
      expect((await payload.findByID({ collection: 'workflows', id: workflowId, depth: 0 }))._status).toBe('draft')

      await payload.create({ collection: 'posts', data: {} })
      expect(await runsOf(workflowId)).toHaveLength(0)
      expect(ranLabels).toEqual([])

      await publish(workflowId)
      await payload.create({ collection: 'posts', data: {} })
      expect(await runsOf(workflowId)).toHaveLength(1)
      expect(ranLabels).toEqual(['published'])
    })

    it('stops running a workflow that is unpublished', async () => {
      newDbFile()
      await init()
      const { workflowId } = await createWorkflow(postsAfterChange, { status: 'published' })
      await payload.create({ collection: 'posts', data: {} })
      expect(await runsOf(workflowId)).toHaveLength(1)

      await unpublish(workflowId)
      await payload.create({ collection: 'posts', data: {} })
      expect(await runsOf(workflowId)).toHaveLength(1)
    })

    it('runs the published version of a workflow that has a newer unpublished draft', async () => {
      newDbFile()
      await init()
      const { stepId, workflowId } = await createWorkflow(postsAfterChange, { status: 'published' })
      // "Save draft" on a published workflow: the change is stored as a
      // version and the published workflow stays as it was.
      await payload.update({
        collection: 'workflows',
        id: workflowId,
        data: { steps: [{ step: stepId, slug: 'capture', stepName: 'capture', inputOverrides: { label: 'unpublished draft' } }] },
        draft: true,
      })
      const latest = await payload.findByID({ collection: 'workflows', id: workflowId, depth: 0, draft: true })
      expect((latest.steps as Array<{ inputOverrides?: { label?: string } }>)[0].inputOverrides?.label).toBe('unpublished draft')

      await payload.create({ collection: 'posts', data: {} })
      const viaCode = await triggerCustomWorkflow(payload, { slug: 'collection-hook' })

      expect(viaCode).toMatchObject([{ status: 'triggered', workflowId }])
      expect(ranLabels).toEqual(['published', 'published'])
    })
  })

  it('started by a global hook, does not run a draft', async () => {
    newDbFile()
    await init()
    const { workflowId } = await createWorkflow({ type: 'global-hook', globalSlug: 'settings', hook: 'afterChange' }, { status: 'draft' })

    await payload.updateGlobal({ slug: 'settings', data: {} })
    expect(await runsOf(workflowId)).toHaveLength(0)

    await publish(workflowId)
    await payload.updateGlobal({ slug: 'settings', data: {} })
    expect(await runsOf(workflowId)).toHaveLength(1)
  })

  it('started by a schedule, does not run a draft and uses up the occurrence', async () => {
    newDbFile()
    await init()
    const { triggerId, workflowId } = await createWorkflow({ type: 'scheduled', schedule: '0 * * * *' }, { status: 'draft' })
    await payload.update({ collection: 'automation-triggers', id: triggerId, data: { lastFiredAt: '2026-03-01T10:00:00.000Z' } })

    const results = await runScheduledTriggers(payload, { now: new Date('2026-03-01T11:00:05.000Z') })

    expect(results.filter((result) => String(result.workflowId) === workflowId)).toEqual([])
    expect(await runsOf(workflowId)).toHaveLength(0)

    // Publishing does not bring the missed occurrence back; the next one fires.
    await publish(workflowId)
    await runScheduledTriggers(payload, { now: new Date('2026-03-01T11:30:00.000Z') })
    expect(await runsOf(workflowId)).toHaveLength(0)
    const next = await runScheduledTriggers(payload, { now: new Date('2026-03-01T12:00:05.000Z') })
    expect(next.filter((result) => String(result.workflowId) === workflowId)).toMatchObject([{ status: 'triggered' }])
  })

  it('started by a webhook, does not run a draft and leaves it out of the response', async () => {
    newDbFile()
    await init()
    const webhook: TriggerData = { type: 'webhook', webhookPath: 'orders', webhookSecret: 'webhook-secret' }
    const { workflowId } = await createWorkflow(webhook, { status: 'draft' })
    const call = async () => {
      const req = await createLocalReq({}, payload)
      Object.assign(req, {
        headers: new Headers({ 'x-webhook-secret': 'webhook-secret' }),
        json: () => Promise.resolve({ orderId: 'abc-123' }),
        routeParams: { webhookPath: 'orders' },
        url: 'http://localhost/api/automation/webhooks/orders',
      })
      const response = await webhookEndpoint.handler(req)
      return { body: (await response.json()) as { workflows?: Array<{ status: string }> }, status: response.status }
    }

    expect(await call()).toMatchObject({ body: { workflows: [] }, status: 200 })
    expect(await runsOf(workflowId)).toHaveLength(0)

    await publish(workflowId)
    expect(await call()).toMatchObject({ body: { workflows: [{ status: 'triggered' }] }, status: 200 })
    expect(await runsOf(workflowId)).toHaveLength(1)
  })

  describe('started from code', () => {
    it('triggerWorkflowById reports a draft as skipped with the reason, and stores nothing', async () => {
      newDbFile()
      await init()
      const { workflowId } = await createWorkflow({ type: 'manual' }, { status: 'draft' })

      const result = await triggerWorkflowById(payload, workflowId, 'manual', {})

      expect(result).toEqual({ reason: 'draft', runId: '', status: 'skipped', workflowId, workflowName: 'workflow published' })
      expect(await runsOf(workflowId)).toHaveLength(0)

      await publish(workflowId)
      expect((await triggerWorkflowById(payload, workflowId, 'manual', {})).status).toBe('triggered')
    })

    it('triggerCustomWorkflow reports each draft as skipped next to the workflows it started', async () => {
      newDbFile()
      await init()
      const draft = await createWorkflow({ type: 'manual' }, { status: 'draft' })
      const published = await createWorkflow({ type: 'manual' }, { status: 'published' })

      const results = await triggerCustomWorkflow(payload, {})

      expect(results).toHaveLength(2)
      expect(results.find((result) => result.workflowId === draft.workflowId)).toMatchObject({ reason: 'draft', runId: '', status: 'skipped' })
      expect(results.find((result) => result.workflowId === published.workflowId)).toMatchObject({ status: 'triggered' })
      expect(await runsOf(draft.workflowId)).toHaveLength(0)
    })

    it('says that a skipped result for a false condition is about the condition', async () => {
      newDbFile()
      await init()
      const { workflowId } = await createWorkflow({ type: 'manual', condition: 'trigger.data.go = true' }, { status: 'published' })

      expect(await triggerWorkflowById(payload, workflowId, 'manual', { go: false })).toMatchObject({ reason: 'condition', status: 'skipped' })
    })
  })

  it('refuses to retry a run of a workflow that was unpublished since', async () => {
    newDbFile()
    await init()
    const { workflowId } = await createWorkflow({ type: 'manual' }, { status: 'published' })
    const { runId } = await triggerWorkflowById(payload, workflowId, 'manual', {})
    await unpublish(workflowId)

    await expect(retryWorkflowRun(payload, runId)).rejects.toThrow(/cannot be retried: Workflow .* is a draft/)
    expect(await runsOf(workflowId)).toHaveLength(1)

    await publish(workflowId)
    expect((await retryWorkflowRun(payload, runId)).status).toBe('completed')
  })

  it('fails a queued run whose workflow was unpublished before its job ran, without running a step', async () => {
    newDbFile()
    await init({ execution: { mode: 'queue' } })
    const { workflowId } = await createWorkflow({ type: 'manual' }, { status: 'published' })
    await triggerWorkflowById(payload, workflowId, 'manual', {})
    expect(await runsOf(workflowId)).toMatchObject([{ status: 'pending' }])
    await unpublish(workflowId)

    await payload.jobs.run()

    const [run] = await runsOf(workflowId)
    expect(run.status).toBe('failed')
    expect(run.error).toContain('is a draft')
    expect(ranLabels).toEqual([])
  })

  it('warns at startup with the number and names of enabled workflows that are drafts', async () => {
    newDbFile()
    await init()
    const warnings: Array<{ details: Record<string, unknown>; message: string }> = []
    const logger = {
      debug: () => undefined,
      warn: (details: Record<string, unknown>, message: string) => {
        warnings.push({ details, message })
      },
    } as unknown as Payload['logger']

    await createWorkflow(postsAfterChange, { status: 'published' })
    await warnAboutEnabledDrafts(payload, logger)
    expect(warnings).toEqual([])

    await createWorkflow(postsAfterChange, { label: 'forgotten', status: 'draft' })
    const disabled = await createWorkflow(postsAfterChange, { label: 'switched off', status: 'draft' })
    await payload.update({ collection: 'workflows', id: disabled.workflowId, data: { _status: 'draft', enabled: false } })
    await warnAboutEnabledDrafts(payload, logger)

    expect(warnings).toHaveLength(1)
    expect(warnings[0].details).toEqual({ draftWorkflows: 1 })
    expect(warnings[0].message).toContain('1 enabled workflow is a draft and does not run: "workflow forgotten"')
  })

  it('keeps running a seeded workflow that an earlier version stored as a draft', async () => {
    newDbFile()
    const seeded = [
      {
        slug: 'seeded-draft',
        name: 'Seeded',
        triggers: [{ type: 'collection-hook' as const, parameters: { collectionSlug: 'posts', hook: 'afterChange' } }],
        steps: [{ name: 'Capture', slug: 'capture', type: captureTask.slug, input: { label: 'seeded' } }],
      },
    ]
    await init({}, seeded)
    const { docs } = await payload.find({ collection: 'workflows', where: { slug: { equals: 'seeded-draft' } }, depth: 0 })
    // What versions up to 0.9.0 left in the database.
    await payload.update({ collection: 'workflows', id: docs[0].id, data: { _status: 'draft' } })
    await payload.destroy()

    await init({}, seeded)
    await payload.create({ collection: 'posts', data: {} })

    expect(ranLabels).toEqual(['seeded'])
  })
})
