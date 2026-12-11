import fs from 'fs'
import os from 'os'
import path from 'path'
import { type Config, getPayload, type Payload, type TaskConfig } from 'payload'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

import type { WorkflowsPluginConfig } from '../../src/plugin/config-types.js'

import { triggerWorkflowById, type TriggerResult } from '../../src/core/trigger-custom-workflow.js'
import { getPluginLogger } from '../../src/plugin/logger.js'
import { CreateDocumentStepTask } from '../../src/steps/index.js'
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

// The collections the workflows of these tests listen to and write in.
// `omega` has no trigger: a chain that ends there has ended.
const LETTERS = ['alpha', 'beta', 'gamma', 'delta', 'omega'] as const
type Letter = (typeof LETTERS)[number]

const withLetters = (config: Config): Config => ({
  ...config,
  collections: [
    ...(config.collections ?? []),
    ...LETTERS.map((slug) => ({ slug, fields: [{ name: 'note', type: 'text' as const }] })),
  ],
})

/**
 * A custom step that creates an `alpha` document through the Local API
 * without the request it was given, as long as there are fewer than `limit`
 * of them. The limit is what ends the test: nothing in the plugin can.
 */
const detachedCreateTask: TaskConfig<string> = {
  slug: 'detached-create',
  label: 'Create without req',
  handler: async ({ input, req }) => {
    const { limit = 4 } = input as { limit?: number }
    const { totalDocs } = await req.payload.count({ collection: 'alpha' })
    if (totalDocs < limit) {
      await req.payload.create({ collection: 'alpha', data: { note: 'detached' } })
    }
    return { output: { totalDocs }, state: 'succeeded' }
  },
}

// What `triggerWorkflowById` answered to the step below, per call.
const selfStartResults: TriggerResult[] = []

/** A custom step that starts the workflow whose id it is given, with its own request. */
const startWorkflowTask: TaskConfig<string> = {
  slug: 'start-workflow',
  label: 'Start a workflow from a step',
  handler: async ({ input, req }) => {
    const { workflowId } = input as { workflowId: string }
    selfStartResults.push(await triggerWorkflowById(req.payload, String(workflowId), 'manual', {}, req))
    return { output: {}, state: 'succeeded' }
  },
}

type StoredRun = { id: number | string; status: string; workflow: number | string }

describe.each(['inline', 'queue'] as const)('loop guard (%s mode)', (mode) => {
  let dbFile: string
  let payload: Payload
  let warn: MockInstance

  const init = async (loopGuard?: WorkflowsPluginConfig['loopGuard']) => {
    payload = await getPayload({
      config: buildTestConfig({
        dbFile,
        pluginOptions: {
          collectionTriggers: { alpha: true, beta: true, delta: true, gamma: true, posts: true },
          execution: { mode },
          ...(loopGuard ? { loopGuard } : {}),
          steps: [noopTask, CreateDocumentStepTask, detachedCreateTask, startWorkflowTask],
        },
        prePlugins: [withLetters],
      }),
      key: uniqueId(),
    })
    warn = vi.spyOn(getPluginLogger(payload), 'warn')
  }

  /** A published workflow with one step of `stepType`, started by `trigger`. */
  const createWorkflow = async (
    name: string,
    trigger: Record<string, unknown>,
    stepType: string,
    config: Record<string, unknown>
  ): Promise<number | string> => {
    const triggerDoc = await payload.create({ collection: 'automation-triggers', data: { name: `${name} trigger`, ...trigger } })
    const step = await payload.create({ collection: 'automation-steps', data: { name: `${name} step`, type: stepType, config } })
    const workflow = await payload.create({
      collection: 'workflows',
      data: {
        _status: 'published',
        name,
        slug: `${name}-${uniqueId()}`,
        steps: [{ slug: 'write', step: step.id, stepName: 'write' }],
        triggers: [triggerDoc.id],
      },
    })
    return workflow.id
  }

  /** A workflow that creates a document in `to` whenever one changes in `on`. */
  const relay = (name: string, on: Letter, to: Letter) =>
    createWorkflow(
      name,
      { type: 'collection-hook', collectionSlug: on, hook: 'afterChange' },
      CreateDocumentStepTask.slug,
      { collectionSlug: to, data: { note: `written by ${name}` } }
    )

  /**
   * Lets everything that was started come to an end. Inline runs are done
   * when the triggering write returns. Queued runs are executed here, and
   * each may queue further runs, so the job runner is called until it finds
   * nothing left; the cap turns a guard that fails into a failing test
   * instead of an endless one.
   */
  const settle = async () => {
    if (mode !== 'queue') {
      return
    }
    for (let round = 0; round < 25; round++) {
      await payload.jobs.run({ limit: 50 })
      const { totalDocs } = await payload.count({ collection: 'workflow-runs', where: { status: { equals: 'pending' } } })
      if (totalDocs === 0) {
        return
      }
    }
    throw new Error('settle: runs kept being queued')
  }

  const runs = async (): Promise<StoredRun[]> => {
    const { docs } = await payload.find({ collection: 'workflow-runs', depth: 0, limit: 200, pagination: false, sort: 'createdAt' })
    return docs as unknown as StoredRun[]
  }
  const runsOf = async (workflowId: number | string) => (await runs()).filter((run) => String(run.workflow) === String(workflowId))
  const count = async (collection: Letter) => (await payload.count({ collection })).totalDocs
  const warnings = () => warn.mock.calls.map((call) => String(call[1] ?? call[0]))

  beforeEach(() => {
    dbFile = path.join(os.tmpdir(), `payload-automation-loop-${uniqueId()}.db`)
    selfStartResults.length = 0
  })

  afterEach(async () => {
    warn?.mockRestore()
    await payload?.destroy()
    removeDbFile(dbFile)
  })

  it('does not start a workflow from a change made by its own step', async () => {
    await init()
    const a = await relay('A', 'alpha', 'alpha')

    await payload.create({ collection: 'alpha', data: { note: 'by the test' } })
    await settle()
    // A second change by somebody else starts the workflow again as usual.
    await payload.create({ collection: 'alpha', data: { note: 'by the test' } })
    await settle()

    const all = await runsOf(a)
    expect(all.map((run) => run.status)).toEqual(['completed', 'completed'])
    // Two documents by the test, one by each run.
    expect(await count('alpha')).toBe(4)
    // Said once, not for every run.
    expect(warnings().filter((message) => message.includes('made by one of its own steps'))).toHaveLength(1)
  })

  it('lets a workflow start itself with allowSelfTrigger, up to maxDepth', async () => {
    await init({ allowSelfTrigger: true, maxDepth: 3 })
    const a = await relay('A', 'alpha', 'alpha')

    await payload.create({ collection: 'alpha', data: { note: 'by the test' } })
    await settle()

    // Depths 0, 1, 2 and 3 ran; the run at depth 4 was refused.
    expect(await runsOf(a)).toHaveLength(4)
    expect(await count('alpha')).toBe(5)
    expect(warnings().filter((message) => message.includes('at depth 4, beyond loopGuard.maxDepth (3)'))).toHaveLength(1)
  })

  it('stops two workflows that start each other at the default depth, and names both', async () => {
    await init()
    const a = await relay('A', 'alpha', 'beta')
    const b = await relay('B', 'beta', 'alpha')

    await payload.create({ collection: 'alpha', data: { note: 'by the test' } })
    await settle()

    // A at depths 0, 2 and 4; B at depths 1, 3 and 5. A at depth 6 is refused.
    expect(await runsOf(a)).toHaveLength(3)
    expect(await runsOf(b)).toHaveLength(3)
    expect((await runs()).every((run) => run.status === 'completed')).toBe(true)
    expect(warnings()).toContain(
      'Workflow "A" not started: a step of workflow "B" would start it at depth 6, beyond loopGuard.maxDepth (5)'
    )
  })

  it('runs a chain of different workflows that stays within the limit, without a warning', async () => {
    await init()
    const a = await relay('A', 'alpha', 'beta')
    const b = await relay('B', 'beta', 'gamma')
    const c = await relay('C', 'gamma', 'omega')

    await payload.create({ collection: 'alpha', data: { note: 'by the test' } })
    await settle()

    for (const workflowId of [a, b, c]) {
      expect((await runsOf(workflowId)).map((run) => run.status)).toEqual(['completed'])
    }
    expect(await count('omega')).toBe(1)
    expect(warnings().filter((message) => message.includes('not started'))).toEqual([])
  })

  it('refuses the first run beyond maxDepth, and no run with maxDepth 0', async () => {
    await init({ maxDepth: 2 })
    const chain = [
      await relay('A', 'alpha', 'beta'),
      await relay('B', 'beta', 'gamma'),
      await relay('C', 'gamma', 'delta'),
      await relay('D', 'delta', 'omega'),
    ]

    await payload.create({ collection: 'alpha', data: { note: 'by the test' } })
    await settle()

    // A, B and C are at depths 0, 1 and 2. D would be at depth 3.
    expect(await Promise.all(chain.map(async (id) => (await runsOf(id)).length))).toEqual([1, 1, 1, 0])
    expect(await count('omega')).toBe(0)
    expect(warnings()).toContain(
      'Workflow "D" not started: a step of workflow "C" would start it at depth 3, beyond loopGuard.maxDepth (2)'
    )

    await payload.destroy()
    removeDbFile(dbFile)
    dbFile = path.join(os.tmpdir(), `payload-automation-loop-${uniqueId()}.db`)
    await init({ maxDepth: 0 })
    const unlimited = [
      await relay('A', 'alpha', 'beta'),
      await relay('B', 'beta', 'gamma'),
      await relay('C', 'gamma', 'delta'),
      await relay('D', 'delta', 'omega'),
    ]

    await payload.create({ collection: 'alpha', data: { note: 'by the test' } })
    await settle()

    expect(await Promise.all(unlimited.map(async (id) => (await runsOf(id)).length))).toEqual([1, 1, 1, 1])
    expect(await count('omega')).toBe(1)
  })

  it('does not see a write a custom step makes without its req', async () => {
    await init()
    const a = await createWorkflow(
      'A',
      { type: 'collection-hook', collectionSlug: 'alpha', hook: 'afterChange' },
      detachedCreateTask.slug,
      { limit: 4 }
    )

    await payload.create({ collection: 'alpha', data: { note: 'by the test' } })
    await settle()

    // The step's write arrives as a change by nobody in particular, so the
    // workflow starts itself until the step stops writing.
    expect(await count('alpha')).toBe(4)
    expect(await runsOf(a)).toHaveLength(4)
    expect(warnings().filter((message) => message.includes('not started'))).toEqual([])
  })

  it('answers a step that starts its own workflow from code with a skipped result', async () => {
    await init()
    const triggerDoc = await payload.create({ collection: 'automation-triggers', data: { name: 'manual', type: 'manual' } })
    const step = await payload.create({
      collection: 'automation-steps',
      data: { name: 'start', type: startWorkflowTask.slug, config: {} },
    })
    const workflow = await payload.create({
      collection: 'workflows',
      data: {
        _status: 'published',
        name: 'Self starter',
        slug: `self-${uniqueId()}`,
        steps: [{ slug: 'start', step: step.id, stepName: 'start' }],
        triggers: [triggerDoc.id],
      },
    })
    await payload.update({
      collection: 'automation-steps',
      id: step.id,
      data: { config: { workflowId: String(workflow.id) } },
    })

    const result = await triggerWorkflowById(payload, String(workflow.id), 'manual')
    await settle()

    expect(result.status).toBe('triggered')
    expect(selfStartResults).toHaveLength(1)
    expect(selfStartResults[0]).toMatchObject({ reason: 'loop-self', runId: '', status: 'skipped' })
    expect(await runsOf(workflow.id)).toHaveLength(1)
  })
})
