import fs from 'fs'
import os from 'os'
import path from 'path'
import { getPayload, type Payload, type TaskConfig } from 'payload'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildTestConfig, noopTask } from './build-test-config.js'
import { triggerCustomWorkflow, triggerWorkflowById } from '../../src/core/trigger-custom-workflow.js'

const uniqueId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

const removeDbFile = (dbFile: string) => {
  for (const suffix of ['', '-shm', '-wal']) {
    const file = `${dbFile}${suffix}`
    if (fs.existsSync(file)) {
      fs.rmSync(file)
    }
  }
}

const failingTask: TaskConfig<string> = {
  slug: 'failing-step',
  label: 'Failing',
  handler: () => Promise.resolve({ errorMessage: 'step exploded', state: 'failed' }),
}

/**
 * Creates a workflow with one step of `stepType` and one manual trigger per
 * entry of `conditions` (`undefined` for a trigger without a condition).
 */
const createManualWorkflow = async (
  payload: Payload,
  {
    conditions = [undefined],
    enabled = true,
    stepType = noopTask.slug,
  }: { conditions?: Array<string | undefined>; enabled?: boolean; stepType?: string } = {},
): Promise<string> => {
  const triggers = []
  for (const condition of conditions) {
    triggers.push(
      await payload.create({
        collection: 'automation-triggers',
        data: { name: 'manual', type: 'manual', condition },
      }),
    )
  }
  const step = await payload.create({
    collection: 'automation-steps',
    data: { name: 'only', type: stepType },
  })
  const workflow = await payload.create({
    collection: 'workflows',
    data: {
      _status: 'published',
      name: 'manual workflow',
      slug: `manual-${uniqueId()}`,
      enabled,
      triggers: triggers.map((trigger) => trigger.id),
      steps: [{ step: step.id, slug: 'only', stepName: 'only', errorHandling: 'stop' }],
    },
  })
  return String(workflow.id)
}

const allRuns = async (payload: Payload) =>
  (await payload.find({ collection: 'workflow-runs', depth: 0 })).docs as unknown as Array<{
    firedTrigger?: unknown
    id: number | string
    status: string
  }>

describe('triggerWorkflowById', () => {
  let dbFile: string
  let payload: Payload

  beforeEach(async () => {
    dbFile = path.join(os.tmpdir(), `payload-automation-trigger-by-id-${uniqueId()}.db`)
    payload = await getPayload({
      config: buildTestConfig({ dbFile, pluginOptions: { steps: [noopTask, failingTask] } }),
      key: uniqueId(),
    })
  })

  afterEach(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  it('returns the run id of a successful run and records the fired trigger', async () => {
    const workflowId = await createManualWorkflow(payload)

    const result = await triggerWorkflowById(payload, workflowId, 'manual')

    const runs = await allRuns(payload)
    expect(runs).toHaveLength(1)
    expect(result).toMatchObject({ runId: String(runs[0].id), status: 'triggered', workflowId })
    expect(runs[0].status).toBe('completed')
    expect(runs[0].firedTrigger).toBeTruthy()
  })

  it('resolves with status failed and the failed run id when a step fails', async () => {
    const workflowId = await createManualWorkflow(payload, { stepType: failingTask.slug })

    const result = await triggerWorkflowById(payload, workflowId, 'manual')

    const runs = await allRuns(payload)
    expect(runs).toHaveLength(1)
    expect(runs[0].status).toBe('failed')
    expect(result.status).toBe('failed')
    expect(result.runId).toBe(String(runs[0].id))
    expect(result.error).toContain('step exploded')
    expect(result.workflowName).toBe('manual workflow')
  })

  // A manual trigger's condition used to be ignored: a workflow whose trigger
  // said `trigger.data.source = "import"` also ran for other sources.
  it('does not start the workflow when the trigger condition is false, and says so', async () => {
    const workflowId = await createManualWorkflow(payload, { conditions: ['trigger.data.source = "import"'] })

    const result = await triggerWorkflowById(payload, workflowId, 'manual', { source: 'other' })

    expect(result).toEqual({ reason: 'condition', runId: '', status: 'skipped', workflowId, workflowName: 'manual workflow' })
    expect(await allRuns(payload)).toHaveLength(0)
  })

  it('starts the workflow when the trigger condition is true', async () => {
    const workflowId = await createManualWorkflow(payload, { conditions: ['trigger.data.source = "import"'] })

    const result = await triggerWorkflowById(payload, workflowId, 'manual', { source: 'import' })

    const runs = await allRuns(payload)
    expect(runs).toHaveLength(1)
    expect(result).toMatchObject({ runId: String(runs[0].id), status: 'triggered' })
  })

  it('counts a condition that cannot be evaluated as false', async () => {
    const workflowId = await createManualWorkflow(payload, { conditions: ['trigger.data.source = ('] })

    const result = await triggerWorkflowById(payload, workflowId, 'manual', { source: 'import' })

    expect(result.status).toBe('skipped')
    expect(await allRuns(payload)).toHaveLength(0)
  })

  it('fires the first of several manual triggers whose condition is true', async () => {
    const workflowId = await createManualWorkflow(payload, {
      conditions: ['trigger.data.source = "import"', 'trigger.data.source = "export"'],
    })
    const workflow = await payload.findByID({ collection: 'workflows', id: workflowId, depth: 0 })
    const [, exportTrigger] = workflow.triggers as Array<number | string>

    const result = await triggerWorkflowById(payload, workflowId, 'manual', { source: 'export' })

    expect(result.status).toBe('triggered')
    const runs = await allRuns(payload)
    expect(runs).toHaveLength(1)
    expect(String(runs[0].firedTrigger)).toBe(String(exportTrigger))

    expect((await triggerWorkflowById(payload, workflowId, 'manual', { source: 'neither' })).status).toBe('skipped')
    expect(await allRuns(payload)).toHaveLength(1)
  })

  it('refuses a disabled workflow without creating a run', async () => {
    const workflowId = await createManualWorkflow(payload, { enabled: false })

    await expect(triggerWorkflowById(payload, workflowId, 'manual')).rejects.toThrow(/disabled/)
    expect(await allRuns(payload)).toHaveLength(0)
  })

  it('still throws when the workflow has no trigger of that type', async () => {
    const workflowId = await createManualWorkflow(payload)

    await expect(triggerWorkflowById(payload, workflowId, 'webhook')).rejects.toThrow(/does not have trigger/)
    expect(await allRuns(payload)).toHaveLength(0)
  })
})

describe('triggerCustomWorkflow', () => {
  let dbFile: string
  let payload: Payload

  beforeEach(async () => {
    dbFile = path.join(os.tmpdir(), `payload-automation-trigger-custom-${uniqueId()}.db`)
    payload = await getPayload({ config: buildTestConfig({ dbFile }), key: uniqueId() })
  })

  afterEach(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  it('skips disabled workflows', async () => {
    const enabledId = await createManualWorkflow(payload)
    await createManualWorkflow(payload, { enabled: false })

    const results = await triggerCustomWorkflow(payload, { slug: 'manual' })

    expect(results.map((r) => r.workflowId)).toEqual([enabledId])
    expect(await allRuns(payload)).toHaveLength(1)
  })

  it('starts only the workflows with a manual trigger when no slug is given', async () => {
    const manualId = await createManualWorkflow(payload)

    // A workflow whose only trigger is a collection hook must not be started.
    const hookTrigger = await payload.create({
      collection: 'automation-triggers',
      data: { name: 'posts afterChange', type: 'collection-hook', collectionSlug: 'posts', hook: 'afterChange' },
    })
    await payload.create({
      collection: 'workflows',
      data: { _status: 'published', name: 'Hook only', slug: `hook-only-${uniqueId()}`, triggers: [hookTrigger.id], steps: [] },
    })

    const results = await triggerCustomWorkflow(payload, { data: { source: 'test' } })

    expect(results.map((r) => r.workflowId)).toEqual([manualId])
    expect(results[0].status).toBe('triggered')
    const runs = await allRuns(payload)
    expect(runs).toHaveLength(1)
  })

  it('reports a workflow whose trigger condition is false as skipped and starts the others', async () => {
    const importId = await createManualWorkflow(payload, { conditions: ['trigger.data.source = "import"'] })
    const exportId = await createManualWorkflow(payload, { conditions: ['trigger.data.source = "export"'] })
    const alwaysId = await createManualWorkflow(payload)

    const results = await triggerCustomWorkflow(payload, { data: { source: 'import' } })

    const statusOf = (workflowId: string) => results.find((result) => result.workflowId === workflowId)?.status
    expect(results).toHaveLength(3)
    expect(statusOf(importId)).toBe('triggered')
    expect(statusOf(exportId)).toBe('skipped')
    expect(statusOf(alwaysId)).toBe('triggered')
    expect(results.find((result) => result.workflowId === exportId)?.runId).toBe('')
    const runs = await allRuns(payload)
    expect(runs).toHaveLength(2)
    // The run records which trigger document fired.
    expect(runs.every((run) => Boolean(run.firedTrigger))).toBe(true)
  })

  it('lets the condition read the user the call names', async () => {
    const workflowId = await createManualWorkflow(payload, { conditions: ['trigger.user.email = "ops@example.com"'] })

    const refused = await triggerCustomWorkflow(payload, { user: { email: 'someone@example.com' } })
    const accepted = await triggerCustomWorkflow(payload, { user: { email: 'ops@example.com' } })

    expect(refused).toMatchObject([{ status: 'skipped', workflowId }])
    expect(accepted).toMatchObject([{ status: 'triggered', workflowId }])
    expect(await allRuns(payload)).toHaveLength(1)
  })

  // 'failed' used to stand in for the id, which read as the id of a run.
  it('reports a workflow that fails before its run exists with an empty run id', async () => {
    const workflowId = await createManualWorkflow(payload)
    const workflow = await payload.findByID({ collection: 'workflows', id: workflowId, depth: 0 })
    const [{ step }] = workflow.steps as Array<{ step: number | string }>
    // Without its step document the workflow cannot be resolved into steps.
    await payload.delete({ collection: 'automation-steps', id: step })

    const results = await triggerCustomWorkflow(payload, {})

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ runId: '', status: 'failed', workflowId })
    expect(results[0].error).toBeTruthy()
    expect(await allRuns(payload)).toHaveLength(0)
  })
})
