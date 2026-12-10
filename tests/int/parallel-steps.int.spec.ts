import fs from 'fs'
import os from 'os'
import path from 'path'
import { createLocalReq, getPayload, type Payload, type TaskConfig } from 'payload'
import { afterEach, describe, expect, it } from 'vitest'

import { withoutTransaction } from '../../src/core/after-commit.js'
import { triggerWorkflowById } from '../../src/core/trigger-custom-workflow.js'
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Writes a note, so the test can tell which steps' writes were kept. The
// pause keeps the steps of one batch in flight at the same time.
const writeNoteTask: TaskConfig<string> = {
  slug: 'write-note-step',
  label: 'Write note',
  handler: async ({ input, req }) => {
    const { label } = input as { label: string }
    await sleep(5)
    const note = await req.payload.create({ collection: 'notes', data: { label }, req })
    return { output: { noteId: note.id }, state: 'succeeded' }
  },
}

const failTask: TaskConfig<string> = {
  slug: 'fail-step',
  label: 'Fail',
  handler: async () => {
    await sleep(5)
    throw new Error('deliberate failure')
  },
}

type StoredRun = {
  status: string
  stepResults?: Array<{ error?: null | string; slug?: string; status?: string }>
}

/**
 * The transaction id an adapter call was made with, or undefined when it was
 * made outside a transaction (always the case on an adapter without them).
 */
const transactionOf = async (args: unknown): Promise<string | undefined> => {
  const req = (args as { req?: { transactionID?: unknown } } | undefined)?.req
  let id: unknown
  try {
    id = await req?.transactionID
  } catch {
    return undefined
  }
  return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined
}

describe('requests of runs and steps', () => {
  let dbFile: string
  let payload: Payload | undefined

  afterEach(async () => {
    if (payload) {
      await payload.destroy()
      payload = undefined
    }
    removeDbFile(dbFile)
  })

  const init = async (): Promise<Payload> => {
    dbFile = path.join(os.tmpdir(), `payload-automation-parallel-${uniqueId()}.db`)
    payload = await getPayload({
      config: buildTestConfig({
        dbFile,
        pluginOptions: { steps: [noopTask, writeNoteTask, failTask] },
        prePlugins: [
          (config) => ({
            ...config,
            collections: [
              ...(config.collections ?? []),
              {
                slug: 'notes',
                fields: [
                  { name: 'label', type: 'text' },
                  { name: 'post', type: 'relationship', relationTo: 'posts' },
                ],
              },
            ],
          }),
        ],
      }),
      key: uniqueId(),
    })
    return payload
  }

  const createWorkflow = async (
    instance: Payload,
    steps: Array<{ slug: string; type: string }>,
    errorHandling: 'continue' | 'stop' = 'stop'
  ): Promise<void> => {
    const trigger = await instance.create({
      collection: 'automation-triggers',
      data: { name: 'posts afterChange', type: 'collection-hook', collectionSlug: 'posts', hook: 'afterChange' },
    })
    const workflowSteps = []
    for (const step of steps) {
      const created = await instance.create({
        collection: 'automation-steps',
        data: { name: step.slug, type: step.type, config: { label: step.slug } },
      })
      workflowSteps.push({ step: created.id, slug: step.slug, stepName: step.slug })
    }
    await instance.create({
      collection: 'workflows',
      data: {
        name: 'parallel steps',
        slug: `parallel-${uniqueId()}`,
        errorHandling,
        triggers: [trigger.id],
        steps: workflowSteps,
      },
    })
  }

  const PARALLEL_STEPS = 8

  // On a database with transactions, Payload opens one per write on the
  // request it is given and lets a concurrent operation on the same request
  // join it. Steps that shared the run's request therefore wrote inside each
  // other's transactions: MongoDB rejects concurrent commands on one
  // transaction ("Given transaction number ... does not match any in-progress
  // transactions"), and on Postgres a step's writes were committed or rolled
  // back with those of another step.
  it('steps of one batch all run, each in transactions of its own', async () => {
    const instance = await init()
    const slugs = Array.from({ length: PARALLEL_STEPS }, (_, index) => `note-${index}`)
    await createWorkflow(instance, slugs.map((slug) => ({ slug, type: writeNoteTask.slug })))

    // Record the transaction of every write the executor makes to a step's
    // job. The step's name is in the data of the write that links the job to
    // its run.
    const transactionsByStep = new Map<string, Promise<string | undefined>>()
    const db = instance.db
    const updateOne = db.updateOne
    db.updateOne = function (args) {
      const stepName = (args.data as { automationStepName?: unknown } | undefined)?.automationStepName
      if (args.collection === 'payload-jobs' && typeof stepName === 'string') {
        transactionsByStep.set(stepName, transactionOf(args))
      }
      return updateOne.call(this, args)
    } as typeof db.updateOne

    const RUNS = 5
    for (let run = 0; run < RUNS; run++) {
      transactionsByStep.clear()
      await instance.create({ collection: 'posts', data: {} })

      expect([...transactionsByStep.keys()].sort()).toEqual(slugs)
      const transactions = (await Promise.all(transactionsByStep.values())).filter((id) => id !== undefined)
      // No two steps wrote in the same transaction. Without transactions
      // (SQLite, a standalone MongoDB) there is nothing to share.
      expect(new Set(transactions).size).toBe(transactions.length)
      if (process.env.TEST_REQUIRE_TRANSACTIONS === 'true') {
        // Set where the database is meant to have transactions, so that a
        // server set up without them does not pass this test unnoticed.
        expect(transactions).toHaveLength(PARALLEL_STEPS)
      }
    }

    const { docs } = await instance.find({ collection: 'workflow-runs', depth: 0, limit: 100 })
    expect(docs).toHaveLength(RUNS)
    for (const run of docs as unknown as StoredRun[]) {
      expect(run.stepResults?.map((result) => [result.slug, result.status, result.error ?? null]).sort()).toEqual(
        slugs.map((slug) => [slug, 'succeeded', null])
      )
      expect(run.status).toBe('completed')
    }
    const notes = await instance.count({ collection: 'notes' })
    expect(notes.totalDocs).toBe(RUNS * PARALLEL_STEPS)
  })

  it('steps of one batch keep what they wrote when another step of the batch fails', async () => {
    const instance = await init()
    const slugs = Array.from({ length: PARALLEL_STEPS }, (_, index) => `note-${index}`)
    await createWorkflow(
      instance,
      // Failing steps between the writing ones, so every writing step runs
      // next to one whose failure is recorded at about the same time.
      slugs.flatMap((slug, index) => [
        { slug, type: writeNoteTask.slug },
        { slug: `fail-${index}`, type: failTask.slug },
      ]),
      'continue'
    )

    await instance.create({ collection: 'posts', data: {} })

    const { docs } = await instance.find({ collection: 'workflow-runs', depth: 0 })
    expect(docs).toHaveLength(1)
    const run = docs[0] as unknown as StoredRun
    const statusOf = (slug: string) => run.stepResults?.find((result) => result.slug === slug)?.status
    for (const [index, slug] of slugs.entries()) {
      expect(statusOf(slug)).toBe('succeeded')
      expect(statusOf(`fail-${index}`)).toBe('failed')
    }
    expect(run.stepResults?.filter((result) => result.status === 'failed').map((result) => result.error)).toEqual(
      slugs.map(() => 'deliberate failure')
    )

    const notes = await instance.find({ collection: 'notes', depth: 0, limit: 100 })
    expect(notes.docs.map((note) => (note as unknown as { label: string }).label).sort()).toEqual(slugs)
  })

  // Payload opens a transaction for a write on the request it is given, and
  // keeps its id on that request until the commit. A run that wrote with the
  // caller's request put its transactions there, where a second run (or the
  // caller's own next operation) picked them up and wrote in a transaction
  // that the first run committed under it.
  it('runs started at the same time from one request leave its transaction alone', async () => {
    const instance = await init()
    const trigger = await instance.create({
      collection: 'automation-triggers',
      data: { name: 'manual', type: 'manual' },
    })
    const step = await instance.create({
      collection: 'automation-steps',
      data: { name: 'note', type: writeNoteTask.slug, config: { label: 'note' } },
    })
    const workflow = await instance.create({
      collection: 'workflows',
      data: {
        name: 'manual workflow',
        slug: `manual-${uniqueId()}`,
        triggers: [trigger.id],
        steps: [{ step: step.id, slug: 'note', stepName: 'note' }],
      },
    })

    // The caller's request, counting every time something sets a transaction
    // on it. Adapters without transactions get a write as well: Payload
    // stores the (empty) answer to "begin a transaction" on the request.
    let transactionWrites = 0
    const req = new Proxy(await createLocalReq({}, instance), {
      set: (target, key, value) => {
        if (key === 'transactionID') {
          transactionWrites += 1
        }
        return Reflect.set(target, key, value, target)
      },
    })

    const CONCURRENT_RUNS = 6
    const results = await Promise.all(
      Array.from({ length: CONCURRENT_RUNS }, () => triggerWorkflowById(instance, String(workflow.id), 'manual', {}, req))
    )

    expect(results.map((result) => result.status)).toEqual(results.map(() => 'triggered'))
    expect(transactionWrites).toBe(0)
    expect(req.transactionID).toBeUndefined()

    const { docs } = await instance.find({ collection: 'workflow-runs', depth: 0, limit: 100 })
    expect((docs as unknown as StoredRun[]).map((run) => run.status)).toEqual(results.map(() => 'completed'))
    expect((await instance.count({ collection: 'notes' })).totalDocs).toBe(CONCURRENT_RUNS)
  })

  // Payload's data loader writes the transaction of the read it populates
  // for onto the request the loader was created for. A view that shared the
  // original request's loader would hand its transaction to that request.
  it('a request view without the transaction populates relationships with a data loader of its own', async () => {
    const instance = await init()
    const post = await instance.create({ collection: 'posts', data: {} })
    await instance.create({ collection: 'notes', data: { label: 'with post', post: post.id } })

    const req = await createLocalReq({}, instance)
    const view = withoutTransaction(req)
    expect(view.payloadDataLoader).toBeDefined()
    expect(view.payloadDataLoader).not.toBe(req.payloadDataLoader)

    // Not an open transaction, so the read itself runs outside one; the
    // loader still records which transaction it was asked to read in.
    view.transactionID = 'transaction-of-the-view'
    const { docs } = await instance.find({ collection: 'notes', depth: 1, req: view })

    expect((docs[0] as unknown as { post?: { id?: unknown } }).post?.id).toEqual(post.id)
    expect(req.transactionID).toBeUndefined()
  })
})
