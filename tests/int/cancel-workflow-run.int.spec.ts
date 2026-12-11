import { claimUpdate } from '@xtr-dev/payload-tx'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createLocalReq, getPayload, type Payload, type PayloadRequest, type TaskConfig } from 'payload'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { WorkflowsPluginConfig } from '../../src/plugin/config-types.js'

import { cancelWorkflowRun } from '../../src/core/cancel-workflow-run.js'
import { retryWorkflowRun } from '../../src/core/retry-workflow-run.js'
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

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Polls until `condition` holds; fails the test when it does not within `timeoutMs`. */
const waitFor = async (condition: () => boolean | Promise<boolean>, timeoutMs = 20000) => {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error('waitFor: condition not met in time')
    }
    await wait(25)
  }
}

// Number of times the probe task's handler was entered, per `label` input.
const calls = new Map<string, number>()
const callCount = (label: string) => calls.get(label) ?? 0

// A probe step with `hold` finishes when the test calls `releaseHeldSteps`,
// so a test decides what happens while the step is executing instead of
// racing a clock.
let releaseHeldSteps: () => void = () => {}
let released: Promise<void> = Promise.resolve()
const holdSteps = () => {
  released = new Promise<void>((resolve) => {
    releaseHeldSteps = resolve
  })
}

/**
 * Counts its calls per `label`. With `hold` it waits for the test before it
 * ends; with `fail` it then ends in an error, otherwise it succeeds.
 */
const probeTask: TaskConfig<string> = {
  slug: 'probe-step',
  label: 'Probe',
  handler: async ({ input }) => {
    const { fail = false, hold = false, label = 'probe' } = input as { fail?: boolean; hold?: boolean; label?: string }
    calls.set(label, callCount(label) + 1)
    if (hold) {
      await released
    }
    if (fail) {
      throw new Error(`${label} failed`)
    }
    return { output: { label }, state: 'succeeded' }
  },
}

type StoredStepResult = {
  attempts?: null | number
  error?: null | string
  nextRetryAt?: null | string
  output?: null | Record<string, unknown>
  slug?: null | string
  status?: null | string
}

type StoredRun = {
  completedAt?: null | string
  error?: null | string
  id: number | string
  logs?: Array<{ level?: string; message?: string }> | null
  status: string
  stepResults?: StoredStepResult[]
}

type StepSpec = {
  config: Record<string, unknown>
  dependencies?: string[]
  retry?: { maxRetries?: number; retryDelay?: number; retryOnFailure?: boolean }
  slug: string
}

describe('cancelWorkflowRun', () => {
  let dbFile: string
  let payload: Payload

  const init = async (pluginOptions: Partial<WorkflowsPluginConfig> = {}, transactions = false) => {
    payload = await getPayload({
      config: buildTestConfig({
        dbFile,
        pluginOptions: { steps: [noopTask, probeTask], ...pluginOptions },
        transactions,
      }),
      key: uniqueId(),
    })
  }

  /** Creates a published workflow on posts afterChange with the given probe steps. */
  const createWorkflow = async (settings: Record<string, unknown>, steps: StepSpec[]) => {
    const trigger = await payload.create({
      collection: 'automation-triggers',
      data: { name: 'posts afterChange', type: 'collection-hook', collectionSlug: 'posts', hook: 'afterChange' },
    })
    const workflowSteps = []
    for (const spec of steps) {
      const step = await payload.create({
        collection: 'automation-steps',
        data: { name: spec.slug, type: probeTask.slug, config: spec.config, ...spec.retry },
      })
      workflowSteps.push({
        step: step.id,
        slug: spec.slug,
        stepName: spec.slug,
        dependencies: (spec.dependencies ?? []).map((slug) => ({ slug })),
      })
    }
    await payload.create({
      collection: 'workflows',
      data: {
        _status: 'published',
        name: 'cancel test',
        slug: `cancel-${uniqueId()}`,
        triggers: [trigger.id],
        steps: workflowSteps,
        ...settings,
      },
    })
  }

  const runs = async (): Promise<StoredRun[]> => {
    const { docs } = await payload.find({ collection: 'workflow-runs', depth: 0, sort: 'createdAt' })
    return docs as unknown as StoredRun[]
  }

  const onlyRun = async (): Promise<StoredRun> => {
    const docs = await runs()
    expect(docs).toHaveLength(1)
    return docs[0]
  }

  const step = (run: StoredRun, slug: string) => run.stepResults?.find((result) => result.slug === slug)
  const messages = (run: StoredRun) => (run.logs ?? []).map((log) => log.message ?? '')

  /**
   * Fires the trigger without waiting for the run, and resolves once the
   * step labelled `label` is executing. Returns the promise of the write
   * that fired the trigger, which settles when the inline run has ended. It
   * is wrapped in an object because an async function that returns a promise
   * only resolves when that promise does.
   */
  const fireUntilStepRuns = async (label: string): Promise<{ fired: Promise<unknown> }> => {
    const fired = payload.create({ collection: 'posts', data: {} })
    // The test awaits it later; until then a rejection must not be unhandled.
    fired.catch(() => undefined)
    await waitFor(() => callCount(label) > 0)
    return { fired }
  }

  beforeEach(() => {
    dbFile = path.join(os.tmpdir(), `payload-automation-cancel-${uniqueId()}.db`)
    calls.clear()
    holdSteps()
  })

  afterEach(async () => {
    // A test that failed before releasing its held step must not leave the
    // handler waiting while the instance shuts down.
    releaseHeldSteps()
    await payload?.destroy()
    removeDbFile(dbFile)
  })

  describe('a running run', () => {
    it('is cancelled at once, lets the executing step finish and starts no later step', async () => {
      await init()
      await createWorkflow({}, [
        { slug: 'first', config: { hold: true, label: 'first' } },
        { slug: 'second', config: { label: 'second' }, dependencies: ['first'] },
      ])
      const { fired } = await fireUntilStepRuns('first')
      const running = await onlyRun()
      expect(running.status).toBe('running')

      const result = await cancelWorkflowRun(payload, running.id)

      expect(result).toEqual({ previousStatus: 'running', runId: running.id, status: 'cancelled' })
      // Stored before the executing step has ended.
      const cancelled = await onlyRun()
      expect(cancelled.status).toBe('cancelled')
      expect(cancelled.completedAt).toBeTruthy()

      releaseHeldSteps()
      await fired

      const done = await onlyRun()
      expect(done.status).toBe('cancelled')
      expect(done.completedAt).toBe(cancelled.completedAt)
      // The step that was executing had its effect, and its result is kept.
      expect(step(done, 'first')).toMatchObject({ status: 'succeeded', output: { label: 'first' } })
      expect(step(done, 'second')).toMatchObject({
        status: 'skipped',
        output: { reason: 'Workflow run cancelled', skipped: true },
      })
      expect(callCount('second')).toBe(0)
      expect(messages(done)).toContain('Workflow run cancelled; steps that had not started were skipped')
      expect(done.error ?? null).toBeNull()
    })

    it('stays cancelled when the step that was executing fails afterwards', async () => {
      await init()
      await createWorkflow({ errorHandling: 'stop' }, [
        { slug: 'first', config: { fail: true, hold: true, label: 'first' } },
        { slug: 'second', config: { label: 'second' }, dependencies: ['first'] },
      ])
      const { fired } = await fireUntilStepRuns('first')
      const running = await onlyRun()

      await cancelWorkflowRun(payload, running.id)
      releaseHeldSteps()
      await fired

      const done = await onlyRun()
      expect(done.status).toBe('cancelled')
      expect(done.error ?? null).toBeNull()
      expect(step(done, 'first')).toMatchObject({ status: 'failed', error: 'first failed' })
      expect(step(done, 'second')?.status).toBe('skipped')
      expect(callCount('second')).toBe(0)
    })

    it('does not retry a failed attempt, and ends a wait for a retry', async () => {
      await init()
      await createWorkflow({ errorHandling: 'stop' }, [
        {
          slug: 'flaky',
          config: { fail: true, label: 'flaky' },
          // Long enough that only the cancel can end the wait within the test.
          retry: { retryOnFailure: true, maxRetries: 3, retryDelay: 600000 },
        },
      ])
      const { fired } = await fireUntilStepRuns('flaky')
      // The first attempt has failed once the run's step waits for its retry.
      await wait(300)
      const running = await onlyRun()
      expect(running.status).toBe('running')

      await cancelWorkflowRun(payload, running.id)
      await fired

      const done = await onlyRun()
      expect(done.status).toBe('cancelled')
      expect(callCount('flaky')).toBe(1)
      expect(step(done, 'flaky')).toMatchObject({ status: 'failed', attempts: 1, error: 'flaky failed' })
    })

    it('is not deleted by discardRunWhen', async () => {
      await init()
      await createWorkflow({ discardRunWhen: 'true' }, [
        { slug: 'first', config: { hold: true, label: 'first' } },
      ])
      const { fired } = await fireUntilStepRuns('first')
      const running = await onlyRun()

      await cancelWorkflowRun(payload, running.id)
      releaseHeldSteps()
      await fired

      const done = await onlyRun()
      expect(done.status).toBe('cancelled')
      expect(step(done, 'first')?.status).toBe('succeeded')
    })

    it('stops at its next write when it was cancelled by another process', async () => {
      await init()
      await createWorkflow({}, [
        { slug: 'first', config: { hold: true, label: 'first' } },
        { slug: 'second', config: { label: 'second' }, dependencies: ['first'] },
      ])
      const { fired } = await fireUntilStepRuns('first')
      const running = await onlyRun()

      // What `cancelWorkflowRun` stores, written without telling the run in
      // this process: all another process can do.
      const stored = await claimUpdate(payload, {
        id: running.id,
        collection: 'workflow-runs',
        onlyIf: { status: 'running' },
        set: { completedAt: new Date(), status: 'cancelled' },
      })
      expect(stored).toBe(true)

      releaseHeldSteps()
      await fired

      const done = await onlyRun()
      expect(done.status).toBe('cancelled')
      expect(step(done, 'first')?.status).toBe('succeeded')
      expect(step(done, 'second')?.status).toBe('skipped')
      expect(callCount('second')).toBe(0)
    })
  })

  describe('what the call returns', () => {
    it('reports a second cancel, a finished run and an unknown run without changing anything', async () => {
      await init()
      await createWorkflow({}, [{ slug: 'first', config: { hold: true, label: 'first' } }])
      const { fired } = await fireUntilStepRuns('first')
      const running = await onlyRun()

      expect((await cancelWorkflowRun(payload, running.id)).status).toBe('cancelled')
      const first = await onlyRun()
      expect(await cancelWorkflowRun(payload, running.id)).toEqual({ runId: running.id, status: 'already-cancelled' })
      expect((await onlyRun()).completedAt).toBe(first.completedAt)

      releaseHeldSteps()
      await fired
      expect(await cancelWorkflowRun(payload, running.id)).toEqual({ runId: running.id, status: 'already-cancelled' })

      // A run that completes: nothing is held any more.
      await payload.create({ collection: 'posts', data: {} })
      const completed = (await runs()).find((run) => run.status === 'completed')!
      expect(completed).toBeDefined()
      expect(await cancelWorkflowRun(payload, completed.id)).toEqual({ runId: completed.id, status: 'finished' })
      expect((await runs()).find((run) => run.id === completed.id)?.status).toBe('completed')

      await payload.delete({ collection: 'workflow-runs', id: completed.id })
      expect(await cancelWorkflowRun(payload, completed.id)).toEqual({ runId: completed.id, status: 'not-found' })
    })

    it('lets a cancelled run be retried as a new run', async () => {
      await init()
      await createWorkflow({}, [
        { slug: 'first', config: { hold: true, label: 'first' } },
        { slug: 'second', config: { label: 'second' }, dependencies: ['first'] },
      ])
      const { fired } = await fireUntilStepRuns('first')
      const running = await onlyRun()
      await cancelWorkflowRun(payload, running.id)
      releaseHeldSteps()
      await fired

      const retried = await retryWorkflowRun(payload, running.id)

      expect(retried.status).toBe('completed')
      expect(retried.id).not.toBe(running.id)
      expect(callCount('second')).toBe(1)
      expect((await runs()).find((run) => run.id === running.id)?.status).toBe('cancelled')
    })
  })

  describe("execution.mode 'queue'", () => {
    it('keeps a queued run from ever starting', async () => {
      await init({ execution: { mode: 'queue' } })
      await createWorkflow({}, [{ slug: 'first', config: { label: 'first' } }])
      await payload.create({ collection: 'posts', data: {} })
      const queued = await onlyRun()
      expect(queued.status).toBe('pending')

      const result = await cancelWorkflowRun(payload, queued.id)
      expect(result).toEqual({ previousStatus: 'pending', runId: queued.id, status: 'cancelled' })

      await payload.jobs.run()

      const done = await onlyRun()
      expect(done.status).toBe('cancelled')
      expect(callCount('first')).toBe(0)
      expect(messages(done)).toContain('Workflow run cancelled before it started')
    })

    it('keeps the retry of a paused run from firing', async () => {
      await init({ execution: { mode: 'queue', maxInProcessRetryDelay: 20 } })
      await createWorkflow({ errorHandling: 'stop' }, [
        {
          slug: 'flaky',
          config: { fail: true, label: 'flaky' },
          retry: { retryOnFailure: true, maxRetries: 2, retryDelay: 500 },
        },
      ])
      await payload.create({ collection: 'posts', data: {} })
      await payload.jobs.run()
      const paused = await onlyRun()
      expect(paused.status).toBe('pending')
      expect(step(paused, 'flaky')?.nextRetryAt).toBeTruthy()

      expect((await cancelWorkflowRun(payload, paused.id)).previousStatus).toBe('pending')

      await wait(700)
      await payload.jobs.run()

      const done = await onlyRun()
      expect(done.status).toBe('cancelled')
      expect(callCount('flaky')).toBe(1)
    })

    it('stops a run a job runner is executing', async () => {
      await init({ execution: { mode: 'queue' } })
      await createWorkflow({}, [
        { slug: 'first', config: { hold: true, label: 'first' } },
        { slug: 'second', config: { label: 'second' }, dependencies: ['first'] },
      ])
      await payload.create({ collection: 'posts', data: {} })
      const jobs = payload.jobs.run()
      await waitFor(() => callCount('first') > 0)
      const running = await onlyRun()
      expect(running.status).toBe('running')

      await cancelWorkflowRun(payload, running.id)
      releaseHeldSteps()
      await jobs

      const done = await onlyRun()
      expect(done.status).toBe('cancelled')
      expect(step(done, 'first')?.status).toBe('succeeded')
      expect(step(done, 'second')?.status).toBe('skipped')
      expect(callCount('second')).toBe(0)
    })
  })

  describe('inside a transaction', () => {
    const transactionalReq = async (): Promise<{ req: PayloadRequest; transactionID: number | string }> => {
      const transactionID = (await payload.db.beginTransaction())!
      const req = await createLocalReq({ req: { transactionID } }, payload)
      return { req, transactionID }
    }

    it('is undone by a rollback and stored by a commit', async () => {
      await init({ execution: { mode: 'queue' } }, true)
      await createWorkflow({}, [{ slug: 'first', config: { label: 'first' } }])
      await payload.create({ collection: 'posts', data: {} })
      const queued = await onlyRun()

      const rolledBack = await transactionalReq()
      expect((await cancelWorkflowRun(payload, queued.id, { req: rolledBack.req })).status).toBe('cancelled')
      await payload.db.rollbackTransaction(rolledBack.transactionID)
      expect((await onlyRun()).status).toBe('pending')

      const committed = await transactionalReq()
      expect((await cancelWorkflowRun(payload, queued.id, { req: committed.req })).status).toBe('cancelled')
      await payload.db.commitTransaction(committed.transactionID)
      expect((await onlyRun()).status).toBe('cancelled')

      await payload.jobs.run()
      expect((await onlyRun()).status).toBe('cancelled')
      expect(callCount('first')).toBe(0)
    })
  })
})
