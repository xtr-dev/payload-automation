import type { Config } from 'payload'

import fs from 'fs'
import os from 'os'
import path from 'path'
import { getPayload, type Payload } from 'payload'
import { afterEach, describe, expect, it } from 'vitest'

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

type Id = number | string

// A host hook on automation-steps that refuses every update. It stands for
// any host validation or hook that fails the usage-count write the workflows
// collection makes after each save.
const refuseStepUpdates: NonNullable<Config['plugins']>[number] = (config) => ({
  ...config,
  collections: (config.collections ?? []).map((collection) =>
    collection.slug !== 'automation-steps'
      ? collection
      : {
          ...collection,
          hooks: {
            ...collection.hooks,
            beforeChange: [
              ...(collection.hooks?.beforeChange ?? []),
              ({ operation }) => {
                if (operation === 'update') {
                  throw new Error('host refuses step updates')
                }
              },
            ],
          },
        },
  ),
})

// The workflows collection keeps `usageCount` on each trigger and step: the
// number of workflows that use it.
describe('usage counts of triggers and steps', () => {
  let dbFile: string
  let payload: Payload

  const start = async (extraPlugins?: Config['plugins']) => {
    dbFile = path.join(os.tmpdir(), `payload-automation-usage-count-${uniqueId()}.db`)
    payload = await getPayload({
      config: buildTestConfig({ dbFile, extraPlugins, transactions: true }),
      key: uniqueId(),
    })
  }

  afterEach(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  const createStep = async (name: string): Promise<Id> =>
    (await payload.create({ collection: 'automation-steps', data: { name, type: noopTask.slug } })).id

  const createTrigger = async (name: string): Promise<Id> =>
    (await payload.create({ collection: 'automation-triggers', data: { name, type: 'manual' } })).id

  const createWorkflow = async (triggerIds: Id[], stepIds: Id[]): Promise<Id> =>
    (
      await payload.create({
        collection: 'workflows',
        data: {
          _status: 'published',
          name: 'Usage',
          slug: `usage-${uniqueId()}`,
          steps: stepIds.map((step, index) => ({ slug: `step-${index}`, step, stepName: `step-${index}` })),
          triggers: triggerIds,
        },
      })
    ).id

  const usage = async (collection: 'automation-steps' | 'automation-triggers', id: Id): Promise<number> =>
    ((await payload.findByID({ collection, id })) as { usageCount?: number }).usageCount ?? 0

  it('keeps the saved workflow when a host hook refuses the usage-count write', async () => {
    await start([refuseStepUpdates])
    const trigger = await createTrigger('t')
    const step = await createStep('s')

    const workflow = await createWorkflow([trigger], [step])

    // The workflow that the create call answered with must exist afterwards.
    // Before, the refused step update rolled back the request's transaction,
    // and with it this workflow.
    expect((await payload.count({ collection: 'workflows', where: { id: { equals: workflow } } })).totalDocs).toBe(1)
    expect(await usage('automation-steps', step)).toBe(1)
    expect(await usage('automation-triggers', trigger)).toBe(1)
  })

  it('lowers the counts when a workflow is deleted', async () => {
    await start()
    const trigger = await createTrigger('t')
    const step = await createStep('s')
    const first = await createWorkflow([trigger], [step])
    await createWorkflow([trigger], [step])
    expect(await usage('automation-triggers', trigger)).toBe(2)

    await payload.delete({ collection: 'workflows', id: first })

    expect(await usage('automation-triggers', trigger)).toBe(1)
    expect(await usage('automation-steps', step)).toBe(1)
  })

  it('lowers the count of a trigger or step that a workflow no longer uses', async () => {
    await start()
    const kept = await createTrigger('kept')
    const dropped = await createTrigger('dropped')
    const keptStep = await createStep('kept')
    const droppedStep = await createStep('dropped')
    const workflow = await createWorkflow([kept, dropped], [keptStep, droppedStep])

    await payload.update({
      collection: 'workflows',
      id: workflow,
      data: { steps: [{ slug: 'step-0', step: keptStep, stepName: 'step-0' }], triggers: [kept] },
    })

    expect(await usage('automation-triggers', kept)).toBe(1)
    expect(await usage('automation-triggers', dropped)).toBe(0)
    expect(await usage('automation-steps', keptStep)).toBe(1)
    expect(await usage('automation-steps', droppedStep)).toBe(0)
  })
})
