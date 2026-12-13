import fs from 'fs'
import os from 'os'
import path from 'path'
import { type Config, getPayload, handleEndpoints, type Payload, type SanitizedConfig, type TaskConfig } from 'payload'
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
type Doc = Record<string, any>
type User = { collection: 'users'; email: string; id: Id }

// Hands its input back as its output, so a test can read from a run what an
// expression in the step's input resolved to.
const echoTask: TaskConfig<string> = {
  slug: 'echo-step',
  label: 'Echo',
  handler: ({ input }) => Promise.resolve({ output: { ...(input as object) }, state: 'succeeded' }),
}

const ORIGINAL_SECRET = 'whsec_original_4c1d'
const NEW_SECRET = 'whsec_of_the_copy_9e7a'

const seeded: SeedWorkflow = {
  slug: 'kiln-alert',
  name: 'Kiln alert',
  triggers: [
    { type: 'global-hook', parameters: { globalSlug: 'settings', hook: 'afterChange' } },
    { type: 'scheduled', parameters: { schedule: '0 9 * * *' } },
    { type: 'webhook', parameters: { webhookPath: 'kiln-alert', webhookSecret: ORIGINAL_SECRET } },
  ],
  steps: [
    { name: 'Read alert', slug: 'read', type: 'echo-step', input: { value: 'from-read' } },
    {
      name: 'Page somebody',
      slug: 'page',
      type: 'echo-step',
      condition: 'steps.read.output.value = "from-read"',
      dependencies: ['read'],
      input: { received: '{{steps.read.output.value}}' },
    },
  ],
}

const idOf = (value: unknown): Id =>
  value !== null && typeof value === 'object' ? (value as { id: Id }).id : (value as Id)

const stepIdsOf = (workflow: Doc): string[] => (workflow.steps as Doc[]).map((row) => String(idOf(row.step)))
const triggerIdsOf = (workflow: Doc): string[] => (workflow.triggers as unknown[]).map((trigger) => String(idOf(trigger)))

// The owner's decision on duplicating (tracker decision 122): a duplicate is
// a workflow of its own. It gets copies of the step and trigger documents of
// the original, and starts in a state in which nothing runs twice.
describe('duplicating a workflow copies its steps and triggers', () => {
  let dbFile: string
  let config: SanitizedConfig
  let key: string
  let payload: Payload
  let editor: User
  let noSteps: User
  let noTriggers: User
  let blind: User
  let seededId: Id

  beforeAll(async () => {
    dbFile = path.join(os.tmpdir(), `payload-automation-duplicate-copies-${uniqueId()}.db`)
    key = uniqueId()
    const emailIsNot = (email: string) => ({ req }: { req: { user?: { email?: string } | null } }) =>
      Boolean(req.user) && req.user?.email !== email
    config = await buildTestConfig({
      dbFile,
      pluginOptions: {
        // Each of these users may do everything with workflows, and lacks
        // one permission on the documents a duplicate copies.
        access: {
          'automation-steps': { create: emailIsNot('no-steps@example.com'), read: emailIsNot('blind@example.com') },
          'automation-triggers': { create: emailIsNot('no-triggers@example.com') },
        },
        steps: [echoTask],
      },
      seedWorkflows: [seeded],
    })
    payload = await getPayload({ config, key })
    const createUser = async (email: string): Promise<User> => {
      const user = await payload.create({ collection: 'users', data: { email, password: 'test-password' } })
      return { collection: 'users', email, id: user.id }
    }
    editor = await createUser('editor@example.com')
    noSteps = await createUser('no-steps@example.com')
    noTriggers = await createUser('no-triggers@example.com')
    blind = await createUser('blind@example.com')
    const { docs } = await payload.find({ collection: 'workflows', where: { slug: { equals: seeded.slug } } })
    seededId = docs[0].id
  })

  afterAll(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  /** A duplicate as REST makes it: with access control, as a user, published. */
  const duplicateAs = (user: User, id: Id, data?: Doc): Promise<Doc> =>
    payload.duplicate({ collection: 'workflows', id, data: data as never, depth: 0, overrideAccess: false, user })

  const original = (): Promise<Doc> => payload.findByID({ collection: 'workflows', id: seededId, depth: 0 })
  const stored = (id: Id): Promise<Doc> => payload.findByID({ collection: 'workflows', id, depth: 0, draft: true })
  const step = (id: Id): Promise<Doc> => payload.findByID({ collection: 'automation-steps', id, depth: 0 })
  const trigger = (id: Id): Promise<Doc> =>
    payload.findByID({ collection: 'automation-triggers', id, depth: 0, showHiddenFields: true })

  const triggersOf = async (workflow: Doc): Promise<Record<string, Doc>> => {
    const byType: Record<string, Doc> = {}
    for (const id of triggerIdsOf(workflow)) {
      const document = await trigger(id)
      byType[document.type as string] = document
    }
    return byType
  }

  const counts = async () => ({
    steps: (await payload.count({ collection: 'automation-steps' })).totalDocs,
    triggers: (await payload.count({ collection: 'automation-triggers' })).totalDocs,
    workflows: (await payload.count({ collection: 'workflows' })).totalDocs,
  })

  const runsOf = async (workflowId: Id): Promise<Doc[]> => {
    const { docs } = await payload.find({
      collection: 'workflow-runs',
      depth: 0,
      pagination: false,
      where: { workflow: { equals: workflowId } },
    })
    return docs
  }

  /** Waits for the runs an event started; with transactions they start after the commit. */
  const waitForRuns = async (workflowId: Id, count: number): Promise<Doc[]> => {
    const deadline = Date.now() + 20_000
    for (;;) {
      const runs = await runsOf(workflowId)
      const finished = runs.filter((run) => run.status === 'completed' || run.status === 'failed')
      if (finished.length >= count || Date.now() > deadline) {
        return runs
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }

  const callWebhook = async (webhookPath: string, secret: string) => {
    const response = await handleEndpoints({
      config,
      payloadInstanceCacheKey: key,
      request: new Request(`http://localhost/api/automation/webhooks/${webhookPath}`, {
        body: JSON.stringify({ kiln: 3 }),
        headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': secret },
        method: 'POST',
      }),
    })
    return { body: (await response.json()) as { workflows?: Array<{ status: string; workflowId: string }> }, status: response.status }
  }

  const switchOn = (user: User, id: Id): Promise<Doc> =>
    payload.update({ collection: 'workflows', id, data: { _status: 'published', enabled: true }, overrideAccess: false, user })

  describe('the copy', () => {
    it('references step and trigger documents of its own, and leaves those of the original alone', async () => {
      const source = await original()
      const before = await counts()

      const copy = await duplicateAs(editor, seededId)

      const after = await counts()
      expect(after).toEqual({ steps: before.steps + 2, triggers: before.triggers + 3, workflows: before.workflows + 1 })
      for (const id of stepIdsOf(copy)) {
        expect(stepIdsOf(source)).not.toContain(id)
      }
      for (const id of triggerIdsOf(copy)) {
        expect(triggerIdsOf(source)).not.toContain(id)
      }
      // The stored copy, not only the response: the duplicate was committed.
      const reread = await stored(copy.id)
      expect(stepIdsOf(reread)).toEqual(stepIdsOf(copy))
      expect(triggerIdsOf(reread)).toEqual(triggerIdsOf(copy))
      // The original still references what it referenced, and each document
      // is counted as used by one workflow.
      const sourceAfter = await original()
      expect(stepIdsOf(sourceAfter)).toEqual(stepIdsOf(source))
      expect(triggerIdsOf(sourceAfter)).toEqual(triggerIdsOf(source))
      for (const id of [...stepIdsOf(source), ...stepIdsOf(copy)]) {
        expect((await step(id)).usageCount).toBe(1)
      }
      for (const id of [...triggerIdsOf(source), ...triggerIdsOf(copy)]) {
        expect((await trigger(id)).usageCount).toBe(1)
      }
    })

    it('keeps the step slugs, dependencies, conditions and inputs, and the display names expressions can use', async () => {
      const source = await original()

      const copy = await duplicateAs(editor, seededId)

      const pick = (workflow: Doc) =>
        (workflow.steps as Doc[]).map((row) => ({
          slug: row.slug,
          condition: row.condition ?? null,
          dependencies: ((row.dependencies as Doc[] | undefined) ?? []).map((dependency) => dependency.slug),
          inputOverrides: row.inputOverrides,
          stepName: row.stepName,
        }))
      expect(pick(copy)).toEqual(pick(source))
      expect(pick(copy).map((row) => row.dependencies)).toEqual([[], ['read']])

      const sourceSteps = await Promise.all(stepIdsOf(source).map(step))
      const copiedSteps = await Promise.all(stepIdsOf(copy).map(step))
      copiedSteps.forEach((copied, index) => {
        expect(copied.name).toBe(`${sourceSteps[index].name} (copy)`)
        expect(copied.type).toBe(sourceSteps[index].type)
        expect(copied.config).toEqual(sourceSteps[index].config)
      })
    })

    it('starts switched off, with a name of its own', async () => {
      const copy = await duplicateAs(editor, seededId)

      expect(copy).toMatchObject({ enabled: false, name: 'Kiln alert (copy)', readOnly: false, runAs: 'author' })
      // The original is still on.
      expect(await original()).toMatchObject({ enabled: true, name: 'Kiln alert', readOnly: true, runAs: 'system' })
    })

    it('is switched on when the duplicate request asks for that', async () => {
      const copy = await duplicateAs(editor, seededId, { enabled: true })

      expect(copy.enabled).toBe(true)
      await payload.update({ collection: 'workflows', id: copy.id, data: { enabled: false }, overrideAccess: false, user: editor })
    })

    it('has steps and triggers the copier can change, where those of the read-only original are locked', async () => {
      const source = await original()
      const copy = await duplicateAs(editor, seededId)
      const asEditor = { overrideAccess: false, user: editor } as const

      const changed = await payload.update({
        collection: 'automation-steps',
        id: stepIdsOf(copy)[0],
        data: { config: { value: 'changed in the copy' } },
        ...asEditor,
      })
      expect(changed.config).toEqual({ value: 'changed in the copy' })
      const copies = await triggersOf(copy)
      const renamed = await payload.update({
        collection: 'automation-triggers',
        id: copies['global-hook'].id,
        data: { name: 'My settings trigger' },
        ...asEditor,
      })
      expect(renamed.name).toBe('My settings trigger')

      await expect(
        payload.update({ collection: 'automation-steps', id: stepIdsOf(source)[0], data: { config: {} }, ...asEditor })
      ).rejects.toMatchObject({ status: 403 })
      expect((await step(stepIdsOf(source)[0])).config).toEqual({ value: 'from-read' })
    })

    it('is what the Duplicate button of the admin panel makes too, as a draft', async () => {
      const { token } = await payload.login({ collection: 'users', data: { email: editor.email, password: 'test-password' } })
      const source = await original()

      const response = await handleEndpoints({
        config,
        payloadInstanceCacheKey: key,
        request: new Request(`http://localhost/api/workflows/${seededId}/duplicate?depth=0`, {
          body: JSON.stringify({ _status: 'draft' }),
          headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' },
          method: 'POST',
        }),
      })
      const { doc } = (await response.json()) as { doc: Doc }

      expect(response.status).toBeLessThan(300)
      expect(doc).toMatchObject({ _status: 'draft', enabled: false, name: 'Kiln alert (copy)' })
      expect(stepIdsOf(doc)).toHaveLength(2)
      expect(stepIdsOf(doc).filter((id) => stepIdsOf(source).includes(id))).toEqual([])
      expect(triggerIdsOf(doc)).toHaveLength(3)
      expect(triggerIdsOf(doc).filter((id) => triggerIdsOf(source).includes(id))).toEqual([])
    })

    it('is what payload.duplicate makes for trusted code, which is not asked for permissions', async () => {
      const source = await original()

      const copy: Doc = await payload.duplicate({ collection: 'workflows', id: seededId, depth: 0 })

      expect(copy).toMatchObject({ _status: 'published', enabled: false, readOnly: false })
      expect(stepIdsOf(copy).filter((id) => stepIdsOf(source).includes(id))).toEqual([])
      expect(triggerIdsOf(copy).filter((id) => triggerIdsOf(source).includes(id))).toEqual([])
      expect((await triggersOf(copy)).webhook.webhookSecretHash ?? null).toBeNull()
    })

    it('copies a step document once when two workflow steps use it, and names each workflow step after the original', async () => {
      const shared = await payload.create({
        collection: 'automation-steps',
        data: { name: 'First step', type: 'echo-step', config: { value: 'from-first' } },
      })
      const hook = await payload.create({
        collection: 'automation-triggers',
        data: { name: 'posts afterChange', type: 'collection-hook', collectionSlug: 'posts', hook: 'afterChange' },
      })
      const source: Doc = await payload.create({
        collection: 'workflows',
        data: {
          _status: 'published',
          name: 'By name',
          slug: `by-name-${uniqueId()}`,
          // The first workflow step has no name of its own, so expressions
          // can name it by the step document's name.
          steps: [
            { slug: 'first', step: shared.id },
            {
              slug: 'second',
              dependencies: [{ slug: 'first' }],
              inputOverrides: { byName: '{{steps.`First step`.output.value}}', bySlug: '{{steps.first.output.value}}' },
              step: shared.id,
              stepName: 'Second',
            },
          ],
          triggers: [hook.id],
        },
        overrideAccess: false,
        user: editor,
      })
      const before = await counts()

      const copy = await duplicateAs(editor, source.id)

      expect((await counts()).steps).toBe(before.steps + 1)
      const [first, second] = copy.steps as Doc[]
      expect(String(idOf(first.step))).toBe(String(idOf(second.step)))
      expect(String(idOf(first.step))).not.toBe(String(shared.id))
      expect((await step(idOf(first.step))).name).toBe('First step (copy)')
      expect(first.stepName).toBe('First step')
      expect(second.stepName).toBe('Second')

      // Both ways of naming the first step resolve when the copy runs.
      await payload.update({ collection: 'workflows', id: source.id, data: { enabled: false }, overrideAccess: false, user: editor })
      await switchOn(editor, copy.id)
      await payload.create({ collection: 'posts', data: {} })
      const [run] = await waitForRuns(copy.id, 1)
      expect(run.status).toBe('completed')
      const result = (run.stepResults as Doc[]).find((entry) => entry.slug === 'second')
      expect(result?.output).toMatchObject({ byName: 'from-first', bySlug: 'from-first' })
      expect(await runsOf(source.id)).toHaveLength(0)
    })

    it('keeps the steps and triggers a duplicate request names itself, and copies only what comes from the original', async () => {
      const own = await payload.create({
        collection: 'automation-triggers',
        data: { name: 'My own trigger', type: 'manual' },
        overrideAccess: false,
        user: editor,
      })
      const before = await counts()

      const copy = await duplicateAs(editor, seededId, { triggers: [own.id] })

      expect(triggerIdsOf(copy)).toEqual([String(own.id)])
      expect(await counts()).toEqual({ steps: before.steps + 2, triggers: before.triggers, workflows: before.workflows + 1 })
    })
  })

  describe('the copied triggers', () => {
    it('get a name of their own and keep what they listen to', async () => {
      const sources = await triggersOf(await original())

      const copies = await triggersOf(await duplicateAs(editor, seededId))

      expect(copies['global-hook']).toMatchObject({
        name: `${sources['global-hook'].name} (copy)`,
        globalSlug: 'settings',
        hook: 'afterChange',
      })
      expect(copies.scheduled).toMatchObject({ name: `${sources.scheduled.name} (copy)`, schedule: '0 9 * * *' })
      expect(copies.webhook.name).toBe(`${sources.webhook.name} (copy)`)
    })

    it('a scheduled trigger starts counting at the time of the copy', async () => {
      const source = (await triggersOf(await original())).scheduled
      // As if the original last fired long ago.
      await payload.db.updateOne({
        collection: 'automation-triggers',
        id: source.id,
        data: { lastFiredAt: '2020-01-01T09:00:00.000Z' },
      })
      const startedAt = Date.now()

      const copy = (await triggersOf(await duplicateAs(editor, seededId))).scheduled

      expect(new Date(copy.lastFiredAt as string).getTime()).toBeGreaterThanOrEqual(startedAt - 1000)
      expect(new Date((await trigger(source.id)).lastFiredAt as string).toISOString()).toBe('2020-01-01T09:00:00.000Z')
    })

    it('a webhook trigger gets its own path and no secret, and cannot fire until it has one', async () => {
      const source = (await triggersOf(await original())).webhook
      const copy = await duplicateAs(editor, seededId)
      const copied = (await triggersOf(copy)).webhook

      expect(copied.webhookPath).toMatch(/^kiln-alert-copy-[a-z0-9]{6}$/)
      expect(copied.webhookSecretHash ?? null).toBeNull()
      expect(source.webhookSecretHash).toMatch(/^[0-9a-f]{64}$/)

      // Even switched on, the copy does not answer to the original's secret.
      await switchOn(editor, copy.id)
      expect((await callWebhook(copied.webhookPath, ORIGINAL_SECRET)).status).toBe(401)
      expect(await runsOf(copy.id)).toHaveLength(0)
    })

    it('a webhook trigger without a secret is not saved by a user until it gets one', async () => {
      const copied = (await triggersOf(await duplicateAs(editor, seededId))).webhook
      const asEditor = { overrideAccess: false, user: editor } as const

      await expect(
        payload.update({ collection: 'automation-triggers', id: copied.id, data: { name: 'Renamed' }, ...asEditor })
      ).rejects.toMatchObject({ name: 'ValidationError', status: 400 })

      await payload.update({
        collection: 'automation-triggers',
        id: copied.id,
        data: { name: 'Renamed', webhookSecret: NEW_SECRET },
        ...asEditor,
      })
      expect(await trigger(copied.id)).toMatchObject({ name: 'Renamed', webhookSecretHash: expect.stringMatching(/^[0-9a-f]{64}$/) })
    })
  })

  describe('what runs', () => {
    it('one event runs only the original until the copy is switched on, and then each workflow once on its own trigger', async () => {
      // Earlier tests left copies switched on or off; this one counts runs of
      // its own copy and of the original only.
      const copy = await duplicateAs(editor, seededId)
      const copiedWebhook = (await triggersOf(copy)).webhook
      const runsOfOriginal = (await runsOf(seededId)).length

      // The global hook both workflows have a trigger for.
      await payload.updateGlobal({ slug: 'settings', data: {} })
      expect(await waitForRuns(seededId, runsOfOriginal + 1)).toHaveLength(runsOfOriginal + 1)
      // The original's webhook.
      const first = await callWebhook('kiln-alert', ORIGINAL_SECRET)
      expect(first.body.workflows).toEqual([expect.objectContaining({ status: 'triggered', workflowId: String(seededId) })])
      expect(await runsOf(seededId)).toHaveLength(runsOfOriginal + 2)
      expect(await runsOf(copy.id)).toHaveLength(0)

      // The admin gives the copy's webhook a secret and switches the copy on.
      await payload.update({
        collection: 'automation-triggers',
        id: copiedWebhook.id,
        data: { webhookSecret: NEW_SECRET },
        overrideAccess: false,
        user: editor,
      })
      await switchOn(editor, copy.id)

      const second = await callWebhook(copiedWebhook.webhookPath, NEW_SECRET)
      expect(second.body.workflows).toEqual([expect.objectContaining({ status: 'triggered', workflowId: String(copy.id) })])
      expect(await runsOf(copy.id)).toHaveLength(1)
      expect(await runsOf(seededId)).toHaveLength(runsOfOriginal + 2)
      // Neither path accepts the other's secret.
      expect((await callWebhook('kiln-alert', NEW_SECRET)).status).toBe(401)
      expect((await callWebhook(copiedWebhook.webhookPath, ORIGINAL_SECRET)).status).toBe(401)

      // The shared event now runs each of the two once.
      await payload.updateGlobal({ slug: 'settings', data: {} })
      expect(await waitForRuns(copy.id, 2)).toHaveLength(2)
      expect(await waitForRuns(seededId, runsOfOriginal + 3)).toHaveLength(runsOfOriginal + 3)
      const [run] = (await runsOf(copy.id)).filter((entry) => entry.status === 'completed')
      expect((run.stepResults as Doc[]).find((entry) => entry.slug === 'page')?.output).toMatchObject({ received: 'from-read' })

      // Switched off again for the tests that follow.
      await payload.update({ collection: 'workflows', id: copy.id, data: { enabled: false }, overrideAccess: false, user: editor })
    })
  })

  describe('a user who may not make the copies', () => {
    const cases = [
      { name: 'may not create steps', message: /you are not allowed to create steps/, user: () => noSteps },
      { name: 'may not create triggers', message: /you are not allowed to create triggers/, user: () => noTriggers },
      { name: 'may not read the steps', message: /you are not allowed to read one of them/, user: () => blind },
    ]

    it.each(cases)('is refused with a 403 when the user $name, and nothing is created', async ({ message, user }) => {
      const before = await counts()

      const refusal = duplicateAs(user(), seededId)

      await expect(refusal).rejects.toMatchObject({ message: expect.stringMatching(message), status: 403 })
      expect(await counts()).toEqual(before)
    })

    it('is refused through REST too, with the reason in the response', async () => {
      const { token } = await payload.login({ collection: 'users', data: { email: noSteps.email, password: 'test-password' } })
      const before = await counts()

      const response = await handleEndpoints({
        config,
        payloadInstanceCacheKey: key,
        request: new Request(`http://localhost/api/workflows/${seededId}/duplicate`, {
          body: JSON.stringify({ _status: 'draft' }),
          headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' },
          method: 'POST',
        }),
      })

      expect(response.status).toBe(403)
      expect(JSON.stringify(await response.json())).toMatch(/you are not allowed to create steps/)
      expect(await counts()).toEqual(before)
    })

    it('can still duplicate a workflow that has no steps of the kind the user lacks', async () => {
      const bare: Doc = await payload.create({
        collection: 'workflows',
        data: { name: 'No steps', slug: `no-steps-${uniqueId()}`, steps: [], triggers: [] },
        overrideAccess: false,
        user: editor,
      })

      const copy = await duplicateAs(noSteps, bare.id)

      expect(copy).toMatchObject({ enabled: false, name: 'No steps (copy)' })
    })
  })

  describe('deleting the copy', () => {
    it('leaves its steps and triggers in the library, as deleting any workflow does, where the copier can delete them', async () => {
      const source = await original()
      const copy = await duplicateAs(editor, seededId)
      const asEditor = { overrideAccess: false, user: editor } as const

      await payload.delete({ collection: 'workflows', id: copy.id, ...asEditor })

      for (const id of stepIdsOf(copy)) {
        expect((await step(id)).name).toMatch(/\(copy\)$/)
        await payload.delete({ collection: 'automation-steps', id, ...asEditor })
      }
      for (const id of triggerIdsOf(copy)) {
        await payload.delete({ collection: 'automation-triggers', id, ...asEditor })
      }
      // The original and its documents are still there.
      expect(stepIdsOf(await original())).toEqual(stepIdsOf(source))
      for (const id of stepIdsOf(source)) {
        expect(await step(id)).toBeTruthy()
      }
      for (const id of triggerIdsOf(source)) {
        expect(await trigger(id)).toBeTruthy()
      }
    })
  })
})

// The copies are written in the transaction of the duplicate. SQLite gets
// transactions switched on for this test; Postgres and MongoDB always have them.
describe('a duplicate that fails after its steps and triggers were copied', () => {
  let dbFile: string
  let payload: Payload

  // A host hook that fails the save of one particular workflow after
  // everything, the copies included, has been written.
  const failingHost: NonNullable<Config['plugins']>[number] = (incoming) => ({
    ...incoming,
    collections: (incoming.collections ?? []).map((collection) =>
      collection.slug !== 'workflows'
        ? collection
        : {
            ...collection,
            hooks: {
              ...collection.hooks,
              afterChange: [
                ...(collection.hooks?.afterChange ?? []),
                ({ doc }) => {
                  if (doc.description === 'fail after the copies') {
                    throw new Error('deliberate failure after the copies')
                  }
                },
              ],
            },
          }
    ),
  })

  beforeAll(async () => {
    dbFile = path.join(os.tmpdir(), `payload-automation-duplicate-rollback-${uniqueId()}.db`)
    payload = await getPayload({
      config: await buildTestConfig({
        dbFile,
        extraPlugins: [failingHost],
        pluginOptions: { steps: [echoTask] },
        seedWorkflows: [seeded],
        transactions: true,
      }),
      key: uniqueId(),
    })
  })

  afterAll(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  it('leaves no workflow, step or trigger behind', async () => {
    const user = await payload.create({ collection: 'users', data: { email: 'editor@example.com', password: 'test-password' } })
    const { docs } = await payload.find({ collection: 'workflows', where: { slug: { equals: seeded.slug } } })
    const count = async (collection: 'automation-steps' | 'automation-triggers' | 'workflows') =>
      (await payload.count({ collection })).totalDocs
    const before = [await count('workflows'), await count('automation-steps'), await count('automation-triggers')]

    const failure = payload.duplicate({
      collection: 'workflows',
      id: docs[0].id,
      data: { description: 'fail after the copies' },
      overrideAccess: false,
      user: { ...user, collection: 'users' },
    })

    await expect(failure).rejects.toThrow('deliberate failure after the copies')
    expect([await count('workflows'), await count('automation-steps'), await count('automation-triggers')]).toEqual(before)

    // The same duplicate without the failure does write all of them.
    await payload.duplicate({
      collection: 'workflows',
      id: docs[0].id,
      overrideAccess: false,
      user: { ...user, collection: 'users' },
    })
    expect([await count('workflows'), await count('automation-steps'), await count('automation-triggers')]).toEqual([
      before[0] + 1,
      before[1] + 2,
      before[2] + 3,
    ])
  })
})
