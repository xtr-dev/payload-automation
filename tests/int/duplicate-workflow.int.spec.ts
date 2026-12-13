import fs from 'fs'
import os from 'os'
import path from 'path'
import { getPayload, handleEndpoints, type Payload, type SanitizedConfig } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { SeedWorkflow } from '../../src/plugin/config-types.js'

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

type Id = number | string
type User = { collection: 'users'; email: string; id: Id }

const seeded: SeedWorkflow = {
  slug: 'opening-hours-changed',
  name: 'Opening hours changed',
  triggers: [{ type: 'global-hook', parameters: { globalSlug: 'settings', hook: 'afterChange' } }],
  steps: [{ name: 'Log', slug: 'log', type: 'noop-step', input: {} }],
}

const relationId = (value: unknown): Id =>
  value !== null && typeof value === 'object' ? (value as { id: Id }).id : (value as Id)

// "Duplicate" in the admin panel is Payload's duplicate operation: a create
// that starts from the stored document, made with the access of the user who
// clicked. A seeded workflow runs as system and is read-only, and neither is
// something a user may give a workflow, so neither may travel to the copy.
describe('duplicating a workflow', () => {
  let dbFile: string
  let config: SanitizedConfig
  let key: string
  let payload: Payload
  let editor: User
  let superAdmin: User
  let seededId: Id

  beforeAll(async () => {
    dbFile = path.join(os.tmpdir(), `payload-automation-duplicate-${uniqueId()}.db`)
    key = uniqueId()
    config = await buildTestConfig({
      dbFile,
      pluginOptions: {
        // Only the super admin may save a workflow that runs as system.
        runAs: { allowSystem: ({ req }) => req.user?.email === 'super@example.com' },
      },
      seedWorkflows: [seeded],
    })
    payload = await getPayload({ config, key })
    const createUser = async (email: string): Promise<User> => {
      const user = await payload.create({ collection: 'users', data: { email, password: 'test-password' } })
      return { collection: 'users', email, id: user.id }
    }
    editor = await createUser('editor@example.com')
    superAdmin = await createUser('super@example.com')
    const { docs } = await payload.find({ collection: 'workflows', where: { slug: { equals: seeded.slug } } })
    seededId = docs[0].id
  })

  afterAll(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  /** A duplicate as the admin panel and REST make it: with access control, as a user. */
  const duplicateAs = (user: User, id: Id) =>
    payload.duplicate({ collection: 'workflows', id, depth: 0, overrideAccess: false, user })

  const authorOf = (workflow: Record<string, unknown>): string => {
    const author = workflow.runAsAuthor as { relationTo: string; value: unknown } | null | undefined
    return author ? `${author.relationTo}:${String(relationId(author.value))}` : 'nobody'
  }

  it('the seeded workflow runs as system and is read-only', async () => {
    const source = await payload.findByID({ collection: 'workflows', id: seededId, depth: 0 })

    expect(source.runAs).toBe('system')
    expect(source.readOnly).toBe(true)
  })

  it('gives a user without the system permission a copy that runs as that user', async () => {
    const copy = await duplicateAs(editor, seededId)

    expect(copy.id).not.toBe(seededId)
    expect(copy.runAs).toBe('author')
    expect(authorOf(copy)).toBe(`users:${editor.id}`)
    // Told apart from the original in the list.
    expect(copy.name).toBe(`${seeded.name} (copy)`)
    // A slug of its own, so the same workflow can be duplicated again.
    expect(copy.slug).toMatch(/^opening-hours-changed-copy-[a-z0-9]+$/)
    expect((copy.steps as Array<{ slug: string }>).map((step) => step.slug)).toEqual(['log'])

    // The stored document, not only the response.
    const stored = await payload.findByID({ collection: 'workflows', id: copy.id, depth: 0, draft: true })
    expect(stored.runAs).toBe('author')
    expect(authorOf(stored)).toBe(`users:${editor.id}`)
  })

  it('makes a copy the user can edit and delete, although the original is read-only', async () => {
    const copy = await duplicateAs(editor, seededId)

    expect(copy.readOnly).toBe(false)
    const renamed = await payload.update({
      collection: 'workflows',
      id: copy.id,
      data: { name: 'My opening hours workflow' },
      overrideAccess: false,
      user: editor,
    })
    expect(renamed.name).toBe('My opening hours workflow')
    await payload.delete({ collection: 'workflows', id: copy.id, overrideAccess: false, user: editor })
    // The original is untouched.
    const source = await payload.findByID({ collection: 'workflows', id: seededId, depth: 0 })
    expect(source).toMatchObject({ name: seeded.name, readOnly: true, runAs: 'system' })
  })

  it('does not copy system for a user who holds the system permission either: the copy starts as a new workflow does', async () => {
    const copy = await duplicateAs(superAdmin, seededId)

    expect(copy.runAs).toBe('author')
    expect(authorOf(copy)).toBe(`users:${superAdmin.id}`)

    // That user can still choose system for the copy, as for any workflow.
    const raised = await payload.update({
      collection: 'workflows',
      id: copy.id,
      data: { runAs: 'system' },
      overrideAccess: false,
      user: superAdmin,
    })
    expect(raised.runAs).toBe('system')
  })

  it('works for the request the Duplicate button of the admin panel sends, and makes a draft', async () => {
    const { token } = await payload.login({
      collection: 'users',
      data: { email: editor.email, password: 'test-password' },
    })

    const response = await handleEndpoints({
      config,
      payloadInstanceCacheKey: key,
      request: new Request(`http://localhost/api/workflows/${seededId}/duplicate?depth=0`, {
        // The panel sends this body for a collection with drafts.
        body: JSON.stringify({ _status: 'draft' }),
        headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' },
        method: 'POST',
      }),
    })
    const body = (await response.json()) as { doc: Record<string, unknown> }

    expect(response.status).toBeLessThan(300)
    expect(body.doc).toMatchObject({ _status: 'draft', readOnly: false, runAs: 'author' })
    expect(authorOf(body.doc)).toBe(`users:${editor.id}`)
  })

  it('never makes the copier act as the author of the original', async () => {
    const original = await payload.create({
      collection: 'workflows',
      data: { name: 'By the super admin', slug: `by-super-${uniqueId()}`, steps: [], triggers: [] },
      overrideAccess: false,
      user: superAdmin,
    })
    expect(original.runAs).toBe('author')
    expect(authorOf(original)).toBe(`users:${superAdmin.id}`)

    const copy = await duplicateAs(editor, original.id)

    expect(copy.runAs).toBe('author')
    expect(authorOf(copy)).toBe(`users:${editor.id}`)
  })

  it('keeps trigger-user, which every user may choose', async () => {
    const original = await payload.create({
      collection: 'workflows',
      data: { name: 'As the trigger user', runAs: 'trigger-user', slug: `trigger-user-${uniqueId()}`, steps: [], triggers: [] },
      overrideAccess: false,
      user: superAdmin,
    })

    const copy = await duplicateAs(editor, original.id)

    expect(copy.runAs).toBe('trigger-user')
    expect(authorOf(copy)).toBe(`users:${editor.id}`)
  })

  it('still refuses a duplicate request that asks for system without the permission', async () => {
    const before = await payload.count({ collection: 'workflows' })

    const refusal = payload.duplicate({
      collection: 'workflows',
      id: seededId,
      data: { runAs: 'system' },
      overrideAccess: false,
      user: editor,
    })

    await expect(refusal).rejects.toMatchObject({ name: 'ValidationError', status: 400 })
    expect((await payload.count({ collection: 'workflows' })).totalDocs).toBe(before.totalDocs)
  })

  it('cannot make a copy read-only through the request', async () => {
    const copy = await payload.duplicate({
      collection: 'workflows',
      id: seededId,
      data: { readOnly: true },
      overrideAccess: false,
      user: editor,
    })

    expect(copy.readOnly).toBe(false)
  })
})
