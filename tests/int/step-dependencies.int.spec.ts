import fs from 'fs'
import os from 'os'
import path from 'path'
import { getPayload, type Payload, type TaskConfig } from 'payload'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildTestConfig } from './build-test-config.js'

const uniqueId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

const removeDbFile = (dbFile: string) => {
  for (const suffix of ['', '-shm', '-wal']) {
    const file = `${dbFile}${suffix}`
    if (fs.existsSync(file)) {
      fs.rmSync(file)
    }
  }
}

const failTask: TaskConfig<string> = {
  slug: 'fail-step',
  label: 'Fail',
  handler: () => Promise.reject(new Error('deliberate failure')),
}

// Labels of the record steps that ran, in the order they ran.
const ranSteps: string[] = []
const recordTask: TaskConfig<string> = {
  slug: 'record-step',
  label: 'Record',
  handler: ({ input }) => {
    ranSteps.push(String((input as { label?: unknown }).label))
    return Promise.resolve({ output: {}, state: 'succeeded' })
  },
}

type StoredRun = {
  error?: null | string
  status: string
  stepResults?: Array<{ output?: Record<string, unknown>; slug?: string; status?: string }>
}

type StepEntry = { condition?: string; dependencies?: string[]; slug: string; type?: 'fail' | 'record' }

// What the README's "Order and failure" section says about dependencies,
// checked on stored runs: which dependents of a failed step still run under
// errorHandling 'continue', and what a dependency that cannot be resolved
// does to a run.
describe('step dependencies', () => {
  let dbFile: string
  let payload: Payload

  beforeEach(async () => {
    dbFile = path.join(os.tmpdir(), `payload-automation-dependencies-${uniqueId()}.db`)
    payload = await getPayload({
      config: buildTestConfig({ dbFile, pluginOptions: { steps: [failTask, recordTask] } }),
      key: uniqueId(),
    })
    ranSteps.length = 0
  })

  afterEach(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  /** Saves a workflow on the posts afterChange hook, fires it once and returns the stored runs. */
  const runWorkflow = async (
    errorHandling: 'continue' | 'stop',
    entries: StepEntry[],
    status: 'draft' | 'published' = 'published',
  ): Promise<StoredRun[]> => {
    const trigger = await payload.create({
      collection: 'automation-triggers',
      data: { name: 'posts afterChange', type: 'collection-hook', collectionSlug: 'posts', hook: 'afterChange' },
    })
    const steps = []
    for (const entry of entries) {
      const document = await payload.create({
        collection: 'automation-steps',
        data:
          entry.type === 'fail'
            ? { name: entry.slug, type: failTask.slug }
            : { name: entry.slug, type: recordTask.slug, config: { label: entry.slug } },
      })
      steps.push({
        step: document.id,
        slug: entry.slug,
        stepName: entry.slug,
        condition: entry.condition,
        dependencies: (entry.dependencies ?? []).map((slug) => ({ slug })),
      })
    }
    await payload.create({
      collection: 'workflows',
      data: { _status: status, name: 'dependencies', slug: `dependencies-${uniqueId()}`, errorHandling, steps, triggers: [trigger.id] },
    })
    await payload.create({ collection: 'posts', data: {} })
    const { docs } = await payload.find({ collection: 'workflow-runs', depth: 0 })
    return docs as unknown as StoredRun[]
  }

  const statusOf = (run: StoredRun, slug: string) => run.stepResults?.find((result) => result.slug === slug)

  describe("under errorHandling 'continue', a step that depends on a failed step", () => {
    it('is skipped when it has no condition', async () => {
      const [run] = await runWorkflow('continue', [
        { slug: 'flaky', type: 'fail' },
        { slug: 'plain', dependencies: ['flaky'] },
      ])

      expect(run.status).toBe('completed')
      expect(statusOf(run, 'plain')).toMatchObject({ output: { reason: 'Dependency "flaky" failed' }, status: 'skipped' })
      expect(ranSteps).toEqual([])
    })

    it('runs when it has a condition of its own that is true, although the condition says nothing about the failed step', async () => {
      const [run] = await runWorkflow('continue', [
        { slug: 'flaky', type: 'fail' },
        { slug: 'with-condition', condition: 'trigger.operation = "create"', dependencies: ['flaky'] },
      ])

      expect(run.status).toBe('completed')
      expect(statusOf(run, 'flaky')?.status).toBe('failed')
      expect(statusOf(run, 'with-condition')?.status).toBe('succeeded')
      expect(ranSteps).toEqual(['with-condition'])
    })

    it('is skipped when its condition also asks for the dependency to have succeeded', async () => {
      const [run] = await runWorkflow('continue', [
        { slug: 'flaky', type: 'fail' },
        {
          slug: 'guarded',
          condition: 'trigger.operation = "create" and steps.flaky.state = "succeeded"',
          dependencies: ['flaky'],
        },
      ])

      expect(run.status).toBe('completed')
      expect(statusOf(run, 'guarded')?.status).toBe('skipped')
      expect(ranSteps).toEqual([])
    })
  })

  describe('a dependency that cannot be resolved', () => {
    it('is accepted when the workflow is saved, and fails the run when the slug does not exist', async () => {
      const [run] = await runWorkflow('continue', [
        { slug: 'first' },
        { slug: 'second', dependencies: ['no-such-step'] },
      ])

      expect(run.status).toBe('failed')
      expect(run.error).toContain('Step "second" depends on non-existent step "no-such-step"')
      expect(ranSteps).toEqual([])
    })

    it('is accepted when the workflow is saved, and fails the run when the dependencies form a cycle', async () => {
      const [run] = await runWorkflow('stop', [
        { slug: 'a', dependencies: ['b'] },
        { slug: 'b', dependencies: ['a'] },
      ])

      expect(run.status).toBe('failed')
      expect(run.error).toContain('Circular dependency detected in workflow steps')
      expect(ranSteps).toEqual([])
    })
  })
})
