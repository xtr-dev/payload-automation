import fs from 'fs'
import os from 'os'
import path from 'path'
import { type Config, createLocalReq, getPayload, type Payload, type PayloadRequest } from 'payload'
import { afterEach, describe, expect, it } from 'vitest'

import type { WorkflowsPluginConfig } from '../../src/plugin/config-types.js'

import { getTransactionID } from '../../src/core/after-commit.js'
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

/**
 * Adds an `articles` collection with a relationship to `posts`. Returning an
 * article at depth > 0 makes Payload populate that relationship through its
 * dataloader, before the collection's afterChange hooks run.
 */
const articlesCollection: NonNullable<Config['plugins']>[number] = (config) => ({
  ...config,
  collections: [
    ...(config.collections ?? []),
    { slug: 'articles', fields: [{ name: 'post', type: 'relationship', relationTo: 'posts' }] },
  ],
})

type StoredRun = { error?: null | string; status: string }

// The suite's default database adapters differ in whether a Local API
// operation runs in a transaction: never on SQLite and on a MongoDB server
// without a replica set, always on Postgres and on a MongoDB replica set. The
// workflow has to run before the operation returns in both cases.
describe('workflows triggered from a hook of a request that populated a relationship', () => {
  let dbFile: string
  let payload: Payload

  const init = async (pluginOptions: Partial<WorkflowsPluginConfig> = {}) => {
    dbFile = path.join(os.tmpdir(), `payload-automation-no-transaction-${uniqueId()}.db`)
    payload = await getPayload({
      config: buildTestConfig({
        dbFile,
        pluginOptions: { collectionTriggers: { articles: true }, steps: [noopTask], ...pluginOptions },
        prePlugins: [articlesCollection],
      }),
      key: uniqueId(),
    })

    const trigger = await payload.create({
      collection: 'automation-triggers',
      data: { name: 'articles afterChange', type: 'collection-hook', collectionSlug: 'articles', hook: 'afterChange' },
    })
    const step = await payload.create({
      collection: 'automation-steps',
      data: { name: 'only', type: noopTask.slug },
    })
    await payload.create({
      collection: 'workflows',
      data: {
        name: 'on article change',
        slug: `articles-${uniqueId()}`,
        triggers: [trigger.id],
        steps: [{ step: step.id, slug: 'only', stepName: 'only' }],
      },
    })
  }

  const findRuns = async () =>
    (await payload.find({ collection: 'workflow-runs', depth: 0 })).docs as unknown as StoredRun[]

  afterEach(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  it('runs the workflow when the created document is returned with its relationship populated', async () => {
    await init()
    const post = await payload.create({ collection: 'posts', data: {} })

    const article = await payload.create({ collection: 'articles', data: { post: post.id }, depth: 1 })

    // The relationship was populated, which is what makes Payload's
    // dataloader rewrite `req.transactionID`.
    expect((article.post as { id: unknown }).id).toEqual(post.id)
    const runs = await findRuns()
    expect(runs.map((run) => run.error ?? null)).toEqual([null])
    expect(runs.map((run) => run.status)).toEqual(['completed'])
  })

  it('runs the workflow on an update whose request populated a relationship before', async () => {
    await init()
    const post = await payload.create({ collection: 'posts', data: {} })
    const article = await payload.create({ collection: 'articles', data: {}, depth: 0 })
    expect((await findRuns()).map((run) => run.status)).toEqual(['completed'])

    const req = await createLocalReq({}, payload)
    await payload.update({ collection: 'articles', id: article.id, data: { post: post.id }, depth: 1, req })
    await payload.update({ collection: 'articles', id: article.id, data: {}, depth: 1, req })

    expect((await findRuns()).map((run) => run.status)).toEqual(['completed', 'completed', 'completed'])
  })
})

describe('getTransactionID', () => {
  let dbFile: string
  let payload: Payload

  afterEach(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  const reqWith = async (transactionID: unknown): Promise<PayloadRequest> => {
    const req = await createLocalReq({}, payload)
    req.transactionID = transactionID as PayloadRequest['transactionID']
    return req
  }

  it('reports no transaction for anything that is not an open transaction of the adapter', async () => {
    dbFile = path.join(os.tmpdir(), `payload-automation-transaction-id-${uniqueId()}.db`)
    payload = await getPayload({ config: buildTestConfig({ dbFile }), key: uniqueId() })

    expect(await getTransactionID(await reqWith(undefined))).toBeUndefined()
    expect(await getTransactionID(await reqWith(null))).toBeUndefined()
    // What an adapter without transactions leaves on the request.
    expect(await getTransactionID(await reqWith(Promise.resolve(null)))).toBeUndefined()
    // What Payload's dataloader turns that promise into.
    expect(await getTransactionID(await reqWith({}))).toBeUndefined()
    expect(await getTransactionID(await reqWith(Promise.resolve({})))).toBeUndefined()
    // An id the adapter has no open transaction for, e.g. one that has ended.
    expect(await getTransactionID(await reqWith('1b0c0e1e-0000-4000-8000-000000000000'))).toBeUndefined()
    expect(await getTransactionID(await reqWith(Promise.resolve('1b0c0e1e-0000-4000-8000-000000000000')))).toBeUndefined()
  })
})
