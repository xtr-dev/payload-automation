import fs from 'fs'
import os from 'os'
import path from 'path'
import { expectTransactions } from '@xtr-dev/payload-tx/testing'
import { type Config, createLocalReq, getPayload, type Payload, type PayloadRequest, type TaskConfig } from 'payload'
import { afterEach, describe, expect, it } from 'vitest'

import type { WorkflowsPluginConfig } from '../../src/plugin/config-types.js'

import { retryWorkflowRun } from '../../src/core/retry-workflow-run.js'
import { runScheduledTriggers } from '../../src/core/scheduled-triggers.js'
import { triggerCustomWorkflow, triggerWorkflowById, type TriggerResult } from '../../src/core/trigger-custom-workflow.js'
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

// What the step found when it looked up, in a transaction of its own, the
// post named in the trigger data: `true` when the post was visible, i.e. the
// transaction that created it had committed.
const postVisibleToStep: boolean[] = []
const lookupTask: TaskConfig<string> = {
  slug: 'lookup-post-step',
  label: 'Look up post',
  handler: async ({ input, req }) => {
    const { fail, postId } = input as { fail?: boolean; postId: number | string }
    const { docs } = await req.payload.find({
      collection: 'posts',
      depth: 0,
      where: { id: { equals: postId } },
    })
    postVisibleToStep.push(docs.length === 1)
    return fail
      ? { errorMessage: 'step exploded', state: 'failed' }
      : { output: { found: docs.length }, state: 'succeeded' }
  },
}

// The result of the call the host hook below made, for the test to inspect.
let resultFromHook: TriggerResult | undefined
let workflowId: string

/**
 * Adds an afterChange hook to `posts` that starts the test's workflow with
 * the hook's own request, which is how a host ends up calling
 * `triggerWorkflowById` inside the transaction of a Local API operation.
 */
const triggeringPostHook: NonNullable<Config['plugins']>[number] = (config) => ({
  ...config,
  collections: (config.collections ?? []).map((collection) =>
    collection.slug === 'posts'
      ? {
          ...collection,
          hooks: {
            ...collection.hooks,
            afterChange: [
              ...(collection.hooks?.afterChange ?? []),
              async ({ doc, req }) => {
                if (req.context.triggerFromHook) {
                  resultFromHook = await triggerWorkflowById(req.payload, workflowId, 'manual', { postId: doc.id }, req)
                }
                if (req.context.failAfterChange) {
                  throw new Error('host hook rejected the post')
                }
                return doc
              },
            ],
          },
        }
      : collection,
  ),
})

type StoredRun = { error?: null | string; id: number | string; status: string; stepResults?: Array<{ status: string }> }

describe('workflows started from code inside a database transaction', () => {
  let dbFile: string
  let payload: Payload

  const init = async (pluginOptions: Partial<WorkflowsPluginConfig> = {}, { failingStep = false } = {}) => {
    dbFile = path.join(os.tmpdir(), `payload-automation-programmatic-tx-${uniqueId()}.db`)
    payload = await getPayload({
      config: buildTestConfig({
        dbFile,
        extraPlugins: [triggeringPostHook],
        // The calls under test need a request inside a database transaction,
        // also on SQLite.
        transactions: true,
        // No collection triggers: the only workflow starts are the calls under test.
        pluginOptions: { collectionTriggers: {}, steps: [lookupTask, noopTask], ...pluginOptions },
      }),
      key: uniqueId(),
    })
    postVisibleToStep.length = 0
    resultFromHook = undefined

    const trigger = await payload.create({
      collection: 'automation-triggers',
      data: { name: 'manual', type: 'manual' },
    })
    const step = await payload.create({
      collection: 'automation-steps',
      data: {
        name: 'lookup',
        type: lookupTask.slug,
        config: { postId: '{{trigger.data.postId}}', ...(failingStep ? { fail: true } : {}) },
      },
    })
    const workflow = await payload.create({
      collection: 'workflows',
      data: {
        _status: 'published',
        name: 'look up a post',
        slug: `lookup-${uniqueId()}`,
        triggers: [trigger.id],
        steps: [{ step: step.id, slug: 'lookup', stepName: 'lookup' }],
      },
    })
    workflowId = String(workflow.id)
  }

  /** Opens a transaction and creates a post in it, as a host would before starting a workflow. */
  const beginWithPost = async () => {
    const transactionID = (await payload.db.beginTransaction())!
    expect(transactionID).toBeTruthy()
    const req: PayloadRequest = await createLocalReq({ req: { transactionID } }, payload)
    const post = await payload.create({ collection: 'posts', data: {}, req })
    return { postId: post.id, req, transactionID }
  }

  const findRuns = async () =>
    (await payload.find({ collection: 'workflow-runs', depth: 0, sort: 'createdAt' })).docs as unknown as StoredRun[]

  afterEach(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  /**
   * A request that still carries its transaction after that transaction was
   * rolled back, as a copy of a request does when it is kept past the
   * operation it belonged to. The post created in the transaction is gone.
   */
  const endedTransaction = async () => {
    const { postId, req, transactionID } = await beginWithPost()
    await payload.db.rollbackTransaction(transactionID)
    expect(req.transactionID).toBe(transactionID)
    return { postId, req }
  }

  // Without transactions every test below would pass without testing anything.
  it('runs on a database with transactions', async () => {
    await init()
    await expectTransactions(payload, { transactions: true })
  })

  describe('triggerWorkflowById', () => {
    it('returns a deferred result and runs the workflow once the transaction has committed', async () => {
      await init()
      const { postId, req, transactionID } = await beginWithPost()

      const result = await triggerWorkflowById(payload, workflowId, 'manual', { postId }, req)

      expect(result).toEqual({
        completion: expect.any(Promise),
        deferred: true,
        runId: '',
        status: 'triggered',
        workflowId,
        workflowName: 'look up a post',
      })
      // The call has returned, but no step has run yet.
      expect(postVisibleToStep).toEqual([])

      await payload.db.commitTransaction(transactionID)

      // The commit waited for the run, so the step has already seen the post.
      expect(postVisibleToStep).toEqual([true])
      const runs = await findRuns()
      expect(runs).toHaveLength(1)
      expect(runs[0].error ?? null).toBeNull()
      expect(runs[0].status).toBe('completed')
      expect(runs[0].stepResults).toMatchObject([{ status: 'succeeded' }])
      expect(await result.completion).toEqual({
        runId: String(runs[0].id),
        status: 'triggered',
        workflowId,
        workflowName: 'look up a post',
      })
    })

    it('starts nothing and resolves completion to null when the transaction is rolled back', async () => {
      await init()
      const { postId, req, transactionID } = await beginWithPost()

      const result = await triggerWorkflowById(payload, workflowId, 'manual', { postId }, req)
      await payload.db.rollbackTransaction(transactionID)

      expect(await result.completion).toBeNull()
      expect(postVisibleToStep).toEqual([])
      expect(await findRuns()).toHaveLength(0)
    })

    it('reports a failed step through completion', async () => {
      await init({}, { failingStep: true })
      const { postId, req, transactionID } = await beginWithPost()

      const result = await triggerWorkflowById(payload, workflowId, 'manual', { postId }, req)
      await payload.db.commitTransaction(transactionID)

      const runs = await findRuns()
      expect(runs.map((run) => run.status)).toEqual(['failed'])
      const completed = await result.completion
      expect(completed).toMatchObject({ runId: String(runs[0].id), status: 'failed' })
      expect(completed?.error).toContain('step exploded')
    })

    it('evaluates the trigger condition right away and defers nothing when it is false', async () => {
      await init()
      const workflow = await payload.findByID({ collection: 'workflows', id: workflowId, depth: 0 })
      await payload.update({
        collection: 'automation-triggers',
        id: (workflow.triggers as Array<number | string>)[0],
        data: { condition: 'trigger.data.wanted = true' },
      })
      const { postId, req, transactionID } = await beginWithPost()

      const result = await triggerWorkflowById(payload, workflowId, 'manual', { postId, wanted: false }, req)

      expect(result).toMatchObject({ runId: '', status: 'skipped' })
      expect(result.deferred).toBeUndefined()
      expect(result.completion).toBeUndefined()
      await payload.db.commitTransaction(transactionID)
      expect(await findRuns()).toHaveLength(0)
      expect(postVisibleToStep).toEqual([])
    })

    it('still throws right away for a workflow that cannot be started', async () => {
      await init()
      const { req, transactionID } = await beginWithPost()

      await expect(triggerWorkflowById(payload, workflowId, 'webhook', {}, req)).rejects.toThrow(/does not have trigger/)

      await payload.db.commitTransaction(transactionID)
      expect(await findRuns()).toHaveLength(0)
    })

    it('called from a collection hook with the hook request, runs before the operation returns', async () => {
      await init()

      const post = await payload.create({ collection: 'posts', context: { triggerFromHook: true }, data: {} })

      // Without the adapter's `transactionOptions` SQLite runs hooks outside a
      // transaction; this file switches them on, so every adapter defers here.
      expect(resultFromHook).toMatchObject({ deferred: true, runId: '', status: 'triggered' })
      expect(postVisibleToStep).toEqual([true])
      const runs = await findRuns()
      expect(runs.map((run) => run.status)).toEqual(['completed'])
      expect(await resultFromHook!.completion).toMatchObject({ runId: String(runs[0].id), status: 'triggered' })
      expect(post.id).toBeTruthy()
    })

    it('called from a collection hook, starts nothing when the operation fails', async () => {
      await init()

      await expect(
        payload.create({ collection: 'posts', context: { failAfterChange: true, triggerFromHook: true }, data: {} }),
      ).rejects.toThrow('host hook rejected the post')

      expect(await resultFromHook!.completion).toBeNull()
      expect(postVisibleToStep).toEqual([])
      expect(await findRuns()).toHaveLength(0)
    })

    it('does not defer a request that has no transaction', async () => {
      await init()
      const post = await payload.create({ collection: 'posts', data: {} })
      const req = await createLocalReq({}, payload)

      const result = await triggerWorkflowById(payload, workflowId, 'manual', { postId: post.id }, req)

      const runs = await findRuns()
      expect(runs.map((run) => run.status)).toEqual(['completed'])
      // Exactly the result of a call without `req`: no deferred, no completion.
      expect(result).toEqual({
        runId: String(runs[0].id),
        status: 'triggered',
        workflowId,
        workflowName: 'look up a post',
      })
    })

    it('does not defer a request whose transactionID is not an open transaction', async () => {
      await init()
      const post = await payload.create({ collection: 'posts', data: {} })
      // What Payload's dataloader leaves on a request of an adapter without
      // transactions; deferring for it would wait for a commit that never comes.
      const req = await createLocalReq({}, payload)
      req.transactionID = {} as PayloadRequest['transactionID']

      const result = await triggerWorkflowById(payload, workflowId, 'manual', { postId: post.id }, req)

      expect(result.deferred).toBeUndefined()
      expect(result.status).toBe('triggered')
      expect((await findRuns()).map((run) => run.status)).toEqual(['completed'])
    })

    it('refuses a request whose transaction has already ended, and starts nothing', async () => {
      await init()
      const { postId, req } = await endedTransaction()

      await expect(triggerWorkflowById(payload, workflowId, 'manual', { postId }, req)).rejects.toThrow(
        /carries a database transaction that has already ended/,
      )

      expect(postVisibleToStep).toEqual([])
      expect(await findRuns()).toHaveLength(0)
    })

    it('in queue mode, records the pending run inside the transaction instead of deferring', async () => {
      await init({ execution: { mode: 'queue' } })

      const rolledBack = await beginWithPost()
      const dropped = await triggerWorkflowById(payload, workflowId, 'manual', { postId: rolledBack.postId }, rolledBack.req)
      expect(dropped.deferred).toBeUndefined()
      expect(dropped.completion).toBeUndefined()
      await payload.db.rollbackTransaction(rolledBack.transactionID)
      expect(await findRuns()).toHaveLength(0)

      const committed = await beginWithPost()
      const result = await triggerWorkflowById(payload, workflowId, 'manual', { postId: committed.postId }, committed.req)
      await payload.db.commitTransaction(committed.transactionID)

      const runs = await findRuns()
      expect(runs.map((run) => run.status)).toEqual(['pending'])
      expect(result).toEqual({
        runId: String(runs[0].id),
        status: 'triggered',
        workflowId,
        workflowName: 'look up a post',
      })
      await payload.jobs.run()
      expect((await findRuns()).map((run) => run.status)).toEqual(['completed'])
      expect(postVisibleToStep).toEqual([true])
    })
  })

  describe('triggerCustomWorkflow', () => {
    it('returns one deferred result per workflow and runs them once the transaction has committed', async () => {
      await init()
      const { postId, req, transactionID } = await beginWithPost()

      const results = await triggerCustomWorkflow(payload, { data: { postId }, req })

      expect(results).toEqual([
        {
          completion: expect.any(Promise),
          deferred: true,
          runId: '',
          status: 'triggered',
          workflowId,
          workflowName: 'look up a post',
        },
      ])
      expect(postVisibleToStep).toEqual([])

      await payload.db.commitTransaction(transactionID)

      expect(postVisibleToStep).toEqual([true])
      const runs = await findRuns()
      expect(runs.map((run) => run.status)).toEqual(['completed'])
      expect(await results[0].completion).toEqual({
        runId: String(runs[0].id),
        status: 'triggered',
        workflowId,
        workflowName: 'look up a post',
      })
    })

    it('starts nothing when the transaction is rolled back', async () => {
      await init()
      const { postId, req, transactionID } = await beginWithPost()

      const results = await triggerCustomWorkflow(payload, { data: { postId }, req })
      await payload.db.rollbackTransaction(transactionID)

      expect(await results[0].completion).toBeNull()
      expect(postVisibleToStep).toEqual([])
      expect(await findRuns()).toHaveLength(0)
    })

    it('reports a failed result for a request whose transaction has already ended, and starts nothing', async () => {
      await init()
      const { postId, req } = await endedTransaction()

      const results = await triggerCustomWorkflow(payload, { data: { postId }, req })

      expect(results).toEqual([
        {
          error: expect.stringMatching(/carries a database transaction that has already ended/),
          runId: 'failed',
          status: 'failed',
          workflowId,
          workflowName: 'look up a post',
        },
      ])
      expect(postVisibleToStep).toEqual([])
      expect(await findRuns()).toHaveLength(0)
    })
  })

  describe('retryWorkflowRun', () => {
    /** A finished run to retry, started outside any transaction. */
    const finishedRun = async () => {
      const post = await payload.create({ collection: 'posts', data: {} })
      const first = await triggerWorkflowById(payload, workflowId, 'manual', { postId: post.id })
      postVisibleToStep.length = 0
      return first.runId
    }

    it('returns a deferred placeholder and retries once the transaction has committed', async () => {
      await init()
      const originalRunId = await finishedRun()
      const { req, transactionID } = await beginWithPost()

      const placeholder = await retryWorkflowRun(payload, originalRunId, { req })

      expect(placeholder).toEqual({
        completion: expect.any(Promise),
        deferred: true,
        id: '',
        status: 'deferred',
      })
      expect(postVisibleToStep).toEqual([])

      await payload.db.commitTransaction(transactionID)

      expect(postVisibleToStep).toEqual([true])
      const runs = await findRuns()
      expect(runs.map((run) => run.status)).toEqual(['completed', 'completed'])
      const newRun = await placeholder.completion
      expect(String(newRun?.id)).toBe(String(runs[1].id))
      expect(String(newRun?.id)).not.toBe(String(originalRunId))
      expect(newRun?.status).toBe('completed')
    })

    it('starts nothing when the transaction is rolled back', async () => {
      await init()
      const originalRunId = await finishedRun()
      const { req, transactionID } = await beginWithPost()

      const placeholder = await retryWorkflowRun(payload, originalRunId, { req })
      await payload.db.rollbackTransaction(transactionID)

      expect(await placeholder.completion).toBeNull()
      expect(postVisibleToStep).toEqual([])
      expect(await findRuns()).toHaveLength(1)
    })

    it('refuses a request whose transaction has already ended, and starts nothing', async () => {
      await init()
      const originalRunId = await finishedRun()
      const { req } = await endedTransaction()

      await expect(retryWorkflowRun(payload, originalRunId, { req })).rejects.toThrow(
        /carries a database transaction that has already ended/,
      )

      expect(postVisibleToStep).toEqual([])
      expect(await findRuns()).toHaveLength(1)
    })

    it('returns the finished run itself for a request that has no transaction', async () => {
      await init()
      const originalRunId = await finishedRun()

      const newRun = await retryWorkflowRun(payload, originalRunId, { req: await createLocalReq({}, payload) })

      expect(newRun.status).toBe('completed')
      expect(newRun.deferred).toBeUndefined()
      expect(newRun.completion).toBeUndefined()
      expect(String(newRun.id)).not.toBe(String(originalRunId))
    })
  })

  describe('runScheduledTriggers', () => {
    const now = new Date('2026-03-10T12:30:00.000Z')
    const due = '2026-03-10T10:00:00.000Z'

    /** An hourly trigger that last fired at `due`, used by one workflow with a no-op step. */
    const createDueWorkflow = async () => {
      const trigger = await payload.create({
        collection: 'automation-triggers',
        data: { name: 'hourly', type: 'scheduled', schedule: '0 * * * *' },
      })
      // Leaves the schedule unchanged, so saving does not reset lastFiredAt.
      await payload.update({ collection: 'automation-triggers', id: trigger.id, data: { lastFiredAt: due } })
      const step = await payload.create({
        collection: 'automation-steps',
        data: { name: 'only', type: noopTask.slug },
      })
      const workflow = await payload.create({
        collection: 'workflows',
        data: {
          _status: 'published',
          name: 'scheduled workflow',
          slug: `scheduled-${uniqueId()}`,
          triggers: [trigger.id],
          steps: [{ step: step.id, slug: 'only', stepName: 'only' }],
        },
      })
      return { triggerId: trigger.id, workflowId: workflow.id }
    }

    const lastFiredAtOf = async (triggerId: number | string) =>
      new Date(
        (await payload.findByID({ collection: 'automation-triggers', id: triggerId, depth: 0 })).lastFiredAt as string,
      ).toISOString()

    it('returns deferred results and runs the workflows once the transaction has committed', async () => {
      await init()
      const scheduled = await createDueWorkflow()
      const { req, transactionID } = await beginWithPost()

      const results = await runScheduledTriggers(payload, { now, req })

      expect(results).toEqual([
        {
          completion: expect.any(Promise),
          deferred: true,
          status: 'triggered',
          triggerId: scheduled.triggerId,
          workflowId: scheduled.workflowId,
        },
      ])

      await payload.db.commitTransaction(transactionID)

      const runs = await findRuns()
      expect(runs.map((run) => run.status)).toEqual(['completed'])
      expect(await results[0].completion).toEqual({
        runId: runs[0].id,
        status: 'triggered',
        triggerId: scheduled.triggerId,
        workflowId: scheduled.workflowId,
      })
      expect(await lastFiredAtOf(scheduled.triggerId)).toBe(now.toISOString())
    })

    it('starts nothing and gives the occurrence back when the transaction is rolled back', async () => {
      await init()
      const scheduled = await createDueWorkflow()
      const { req, transactionID } = await beginWithPost()

      const results = await runScheduledTriggers(payload, { now, req })
      await payload.db.rollbackTransaction(transactionID)

      expect(await results[0].completion).toBeNull()
      expect(await findRuns()).toHaveLength(0)
      // The claim was part of the transaction, so a later tick fires the occurrence.
      expect(await lastFiredAtOf(scheduled.triggerId)).toBe(due)
      const later = await runScheduledTriggers(payload, { now })
      expect(later).toMatchObject([{ status: 'triggered' }])
      expect((await findRuns()).map((run) => run.status)).toEqual(['completed'])
    })

    it('starts no workflow when the transaction ends between the claim and the start', async () => {
      await init()
      const scheduled = await createDueWorkflow()
      const { req, transactionID } = await beginWithPost()

      // Roll the transaction back right after the tick has claimed the
      // trigger in it, as a failed operation sharing the transaction would.
      const find = payload.find.bind(payload)
      payload.find = (async (args: Parameters<Payload['find']>[0]) => {
        if (args.collection === 'workflows') {
          await payload.db.rollbackTransaction(transactionID)
        }
        return find(args)
      }) as Payload['find']

      let results
      try {
        results = await runScheduledTriggers(payload, { now, req })
      } finally {
        payload.find = find
      }

      expect(results).toEqual([
        {
          error: expect.stringMatching(/carries a database transaction that has already ended/),
          status: 'failed',
          triggerId: scheduled.triggerId,
          workflowId: scheduled.workflowId,
        },
      ])
      expect(await findRuns()).toHaveLength(0)
      // The claim was rolled back with the transaction, so the occurrence
      // fires on a later tick, once.
      expect(await lastFiredAtOf(scheduled.triggerId)).toBe(due)
      const later = await runScheduledTriggers(payload, { now })
      expect(later).toMatchObject([{ status: 'triggered' }])
      expect((await findRuns()).map((run) => run.status)).toEqual(['completed'])
    })
  })
})
