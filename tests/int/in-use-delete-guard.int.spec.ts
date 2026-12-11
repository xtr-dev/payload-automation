import fs from 'fs'
import os from 'os'
import path from 'path'
import { getPayload, type Payload } from 'payload'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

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

// Deleting a step or trigger document that a workflow uses left that
// workflow unable to start (or never firing), with nothing said at the time
// of the delete.
describe('deleting a trigger or step that a workflow uses', () => {
  let dbFile: string
  let payload: Payload
  // An admin user, as the admin panel and REST act for.
  let admin: Record<string, unknown>

  beforeEach(async () => {
    dbFile = path.join(os.tmpdir(), `payload-automation-delete-guard-${uniqueId()}.db`)
    payload = await getPayload({ config: buildTestConfig({ dbFile }), key: uniqueId() })
    const user = await payload.create({ collection: 'users', data: { email: 'admin@example.com', password: 'admin-password' } })
    admin = { ...user, collection: 'users' }
  })

  afterEach(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  const createStep = async (name: string): Promise<Id> =>
    (await payload.create({ collection: 'automation-steps', data: { name, type: noopTask.slug } })).id

  const createTrigger = async (name: string): Promise<Id> =>
    (await payload.create({ collection: 'automation-triggers', data: { name, type: 'manual' } })).id

  const stepEntries = (stepIds: Id[]) => stepIds.map((step, index) => ({ step, slug: `step-${index}`, stepName: `step-${index}` }))

  const createWorkflow = async (name: string, triggerIds: Id[], stepIds: Id[], status: 'draft' | 'published' = 'published'): Promise<Id> =>
    (
      await payload.create({
        collection: 'workflows',
        data: { _status: status, name, slug: `guard-${uniqueId()}`, triggers: triggerIds, steps: stepEntries(stepIds) },
      })
    ).id

  /** A delete as the admin panel, REST and GraphQL make it: with access control, as a user. */
  const deleteAsAdmin = (collection: 'automation-steps' | 'automation-triggers', id: Id) =>
    payload.delete({ collection, id, overrideAccess: false, user: admin })

  const exists = async (collection: 'automation-steps' | 'automation-triggers', id: Id): Promise<boolean> =>
    (await payload.count({ collection, where: { id: { equals: id } } })).totalDocs === 1

  it('refuses to delete a step that a workflow uses, and names the workflow', async () => {
    const step = await createStep('used')
    await createWorkflow('Order mails', [await createTrigger('t')], [step])

    const refusal = deleteAsAdmin('automation-steps', step)

    await expect(refusal).rejects.toThrow('This step cannot be deleted: it is used by the workflow "Order mails"')
    await expect(refusal).rejects.toMatchObject({ status: 409 })
    expect(await exists('automation-steps', step)).toBe(true)
  })

  it('refuses to delete a trigger that workflows use, and names them', async () => {
    const trigger = await createTrigger('shared')
    await createWorkflow('First', [trigger], [await createStep('a')])
    await createWorkflow('Second', [trigger], [await createStep('b')], 'draft')

    const refusal = deleteAsAdmin('automation-triggers', trigger)

    await expect(refusal).rejects.toThrow(/This trigger cannot be deleted: it is used by the workflows ("First", "Second"|"Second", "First")/)
    expect(await exists('automation-triggers', trigger)).toBe(true)
  })

  it('allows the delete once the document is taken out of the workflow', async () => {
    const [kept, removed] = [await createStep('kept'), await createStep('removed')]
    const trigger = await createTrigger('t')
    const spare = await createTrigger('spare')
    const workflow = await createWorkflow('Shrinking', [trigger, spare], [kept, removed])

    await payload.update({ collection: 'workflows', id: workflow, data: { _status: 'published', steps: stepEntries([kept]), triggers: [trigger] } })

    await deleteAsAdmin('automation-steps', removed)
    await deleteAsAdmin('automation-triggers', spare)
    expect(await exists('automation-steps', removed)).toBe(false)
    expect(await exists('automation-triggers', spare)).toBe(false)
  })

  it('allows deleting a document no workflow uses', async () => {
    const step = await createStep('unused')
    await deleteAsAdmin('automation-steps', step)
    expect(await exists('automation-steps', step)).toBe(false)
  })

  it('does not hold up trusted code, which does not apply access control', async () => {
    const step = await createStep('used')
    const trigger = await createTrigger('used')
    await createWorkflow('Trusted', [trigger], [step])

    await payload.delete({ collection: 'automation-steps', id: step })
    await payload.delete({ collection: 'automation-triggers', id: trigger })

    expect(await exists('automation-steps', step)).toBe(false)
    expect(await exists('automation-triggers', trigger)).toBe(false)
  })

  it('counts the unpublished draft of a published workflow, but not its older versions', async () => {
    const [published, drafted, historic] = [await createStep('published'), await createStep('drafted'), await createStep('historic')]
    const trigger = await createTrigger('t')
    // First published with `historic`, then with `published`: `historic` is
    // only in an older version.
    const workflow = await createWorkflow('Versions', [trigger], [historic])
    await payload.update({ collection: 'workflows', id: workflow, data: { _status: 'published', steps: stepEntries([published]) } })
    // "Save draft": only the latest version references `drafted`.
    await payload.update({ collection: 'workflows', id: workflow, data: { steps: stepEntries([published, drafted]) }, draft: true })

    await expect(deleteAsAdmin('automation-steps', drafted)).rejects.toThrow('it is used by the workflow "Versions"')
    await expect(deleteAsAdmin('automation-steps', published)).rejects.toThrow('it is used by the workflow "Versions"')
    await deleteAsAdmin('automation-steps', historic)
    expect(await exists('automation-steps', historic)).toBe(false)
  })

  it('in a bulk delete, refuses the used documents and deletes the others', async () => {
    const [used, unused] = [await createStep('used'), await createStep('unused')]
    await createWorkflow('Bulk', [await createTrigger('t')], [used])

    const result = await payload.delete({
      collection: 'automation-steps',
      overrideAccess: false,
      user: admin,
      where: { id: { in: [used, unused] } },
    })

    expect(result.docs.map((doc) => doc.id)).toEqual([unused])
    expect(result.errors).toHaveLength(1)
    expect(String(result.errors[0].id)).toBe(String(used))
    expect(result.errors[0].message).toContain('it is used by the workflow "Bulk"')
    expect(await exists('automation-steps', used)).toBe(true)
    expect(await exists('automation-steps', unused)).toBe(false)
  })
})
