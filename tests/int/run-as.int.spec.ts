import fs from 'fs'
import os from 'os'
import path from 'path'
import { type Config, createLocalReq, getPayload, type Payload, type PayloadRequest, type TaskConfig } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { SeedWorkflow, WorkflowsPluginConfig } from '../../src/plugin/config-types.js'

import { getRunAs, retryWorkflowRun, runScheduledTriggers, triggerWorkflowById } from '../../src/exports/server.js'
import {
  CreateDocumentStepTask,
  DeleteDocumentStepTask,
  ReadDocumentStepTask,
  UpdateDocumentStepTask,
} from '../../src/steps/index.js'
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

// Unique values, so a search through serialized data cannot match anything else.
const ORDER_SECRET = 'secret_order_5d1e7a'
const CUSTOMER_VAT = 'vat_customer_93bc04'

type AnyUser = { collection?: string; id: number | string; role?: string }

const roleOf = (req: PayloadRequest): string | undefined => (req.user as AnyUser | null)?.role

/**
 * A shop whose access control distinguishes four kinds of requester:
 * - `admin` (users): everything, including the secret fields;
 * - `editor` (users): reads and updates orders, but not their `secret`, and
 *   cannot create or delete them;
 * - `viewer` (users): reads only orders with status `open` (a query constraint);
 * - nobody: reads `articles` only.
 * `members` is a second auth collection, whose users read orders like an editor.
 */
const withShop: NonNullable<Config['plugins']>[number] = (config) => ({
  ...config,
  collections: [
    ...(config.collections ?? []).map((collection) =>
      collection.slug === 'users'
        ? { ...collection, fields: [...collection.fields, { name: 'role', type: 'text' as const }] }
        : collection),
    { slug: 'members', auth: true, fields: [{ name: 'role', type: 'text' }] },
    {
      slug: 'orders',
      access: {
        create: ({ req }) => roleOf(req) === 'admin',
        delete: ({ req }) => roleOf(req) === 'admin',
        read: ({ req }) => {
          if (!req.user) {
            return false
          }
          return roleOf(req) === 'viewer' ? { status: { equals: 'open' } } : true
        },
        update: ({ req }) => roleOf(req) === 'admin' || roleOf(req) === 'editor',
      },
      fields: [
        { name: 'number', type: 'text' },
        { name: 'status', type: 'text' },
        { name: 'total', type: 'number' },
        { name: 'secret', type: 'text', access: { read: ({ req }) => roleOf(req) === 'admin' } },
        { name: 'customer', type: 'relationship', relationTo: 'customers' },
      ],
    },
    {
      slug: 'customers',
      access: { read: ({ req }) => Boolean(req.user) },
      fields: [
        { name: 'name', type: 'text' },
        { name: 'vat', type: 'text', access: { read: ({ req }) => roleOf(req) === 'admin' } },
      ],
    },
    {
      slug: 'articles',
      access: { create: () => true, read: () => true },
      fields: [{ name: 'title', type: 'text' }],
    },
  ],
})

// Inputs the capture step received at run time.
const capturedInputs: Array<Record<string, any>> = []
const captureTask: TaskConfig<string> = {
  slug: 'capture-step',
  label: 'Capture',
  handler: ({ input }) => {
    capturedInputs.push(input as Record<string, any>)
    return Promise.resolve({ output: { received: true }, state: 'succeeded' })
  },
}

// A custom step that reads orders the way the README tells custom steps to.
const customReadTask: TaskConfig<string> = {
  slug: 'custom-read-step',
  label: 'Custom read',
  handler: async ({ req }) => {
    const runAs = getRunAs(req)
    const { docs } = await req.payload.find({ collection: 'orders', depth: 0, ...runAs.access })
    return {
      output: {
        docs,
        mode: runAs.mode,
        overrideAccess: runAs.access.overrideAccess,
        requestUser: req.user ? `${req.user.collection}:${req.user.id}` : null,
        user: runAs.user ? `${runAs.user.collection}:${runAs.user.id}` : null,
      },
      state: 'succeeded',
    }
  },
}

// Fails while `failingShouldFail`, so a run can be stored as failed and retried.
let failingShouldFail = false
const failingTask: TaskConfig<string> = {
  slug: 'failing-step',
  label: 'Failing',
  retries: 0,
  handler: () => {
    if (failingShouldFail) {
      throw new Error('failing step failed')
    }
    return Promise.resolve({ output: { ok: true }, state: 'succeeded' })
  },
}

const steps = [
  ReadDocumentStepTask,
  CreateDocumentStepTask,
  UpdateDocumentStepTask,
  DeleteDocumentStepTask,
  captureTask,
  customReadTask,
  failingTask,
]

const instances: Array<{ dbFile: string; payload: Payload }> = []

const startPayload = async (
  pluginOptions: Partial<WorkflowsPluginConfig> = {},
  seedWorkflows?: SeedWorkflow[]
): Promise<Payload> => {
  const dbFile = path.join(os.tmpdir(), `payload-automation-run-as-${uniqueId()}.db`)
  const config = await buildTestConfig({
    dbFile,
    pluginOptions: {
      collectionTriggers: { articles: true, orders: true },
      steps,
      ...pluginOptions,
    },
    prePlugins: [withShop],
    seedWorkflows,
  })
  const payload = await getPayload({ config, key: `run-as-${uniqueId()}` })
  instances.push({ dbFile, payload })
  return payload
}

afterAll(async () => {
  for (const { dbFile, payload } of instances) {
    await payload.destroy()
    removeDbFile(dbFile)
  }
})

type Shop = {
  admin: AnyUser
  closedOrder: { id: number | string }
  customer: { id: number | string }
  editor: AnyUser
  member: AnyUser
  openOrder: { id: number | string }
  viewer: AnyUser
}

/** Users of every kind, one customer and two orders (one `open`, one `closed`). */
const seedShop = async (payload: Payload): Promise<Shop> => {
  const createUser = async (collection: 'members' | 'users', role: string): Promise<AnyUser> => {
    const user = await payload.create({
      collection,
      data: { email: `${role}-${uniqueId()}@example.com`, password: 'test-password', role },
    })
    return { ...(user as unknown as AnyUser), collection }
  }
  const admin = await createUser('users', 'admin')
  const editor = await createUser('users', 'editor')
  const viewer = await createUser('users', 'viewer')
  const member = await createUser('members', 'member')
  const customer = await payload.create({ collection: 'customers', data: { name: 'Ada', vat: CUSTOMER_VAT } })
  const openOrder = await payload.create({
    collection: 'orders',
    data: { number: 'ORD-open', customer: customer.id, secret: ORDER_SECRET, status: 'open', total: 10 },
  })
  const closedOrder = await payload.create({
    collection: 'orders',
    data: { number: 'ORD-closed', customer: customer.id, secret: ORDER_SECRET, status: 'closed', total: 20 },
  })
  return { admin, closedOrder, customer, editor, member, openOrder, viewer }
}

type StepDef = { condition?: string; dependsOn?: string[]; input: Record<string, unknown>; slug: string; type: string }
type TriggerDef = Record<string, unknown> & { type: string }

const manualTrigger: TriggerDef = { type: 'manual' }
const hookTrigger = (collectionSlug: string, hook: string, condition?: string): TriggerDef => ({
  collectionSlug,
  condition,
  hook,
  type: 'collection-hook',
})

/**
 * Creates a workflow with its triggers and steps. With `as`, the workflow is
 * saved by that user through the Local API (still without access control,
 * like trusted host code acting for a user), which makes the user its author.
 */
const createWorkflow = async (
  payload: Payload,
  options: {
    as?: AnyUser
    errorHandling?: string
    runAs?: string
    steps: StepDef[]
    triggers?: TriggerDef[]
  }
) => {
  const triggerIds: Array<number | string> = []
  for (const trigger of options.triggers ?? [manualTrigger]) {
    const created = await payload.create({
      collection: 'automation-triggers',
      data: { name: `trigger-${uniqueId()}`, ...trigger },
    })
    triggerIds.push(created.id)
  }
  const workflowSteps = []
  for (const step of options.steps) {
    const created = await payload.create({
      collection: 'automation-steps',
      data: { name: step.slug, config: step.input, type: step.type },
    })
    workflowSteps.push({
      condition: step.condition,
      dependencies: (step.dependsOn ?? []).map((slug) => ({ slug })),
      slug: step.slug,
      step: created.id,
      stepName: step.slug,
    })
  }
  return payload.create({
    collection: 'workflows',
    data: {
      _status: 'published',
      name: `run-as-${uniqueId()}`,
      slug: `run-as-${uniqueId()}`,
      steps: workflowSteps,
      triggers: triggerIds,
      ...(options.errorHandling ? { errorHandling: options.errorHandling } : {}),
      ...(options.runAs ? { runAs: options.runAs } : {}),
    },
    ...(options.as ? { user: options.as } : {}),
  })
}

const readOrders: StepDef = { slug: 'read', type: 'read-document', input: { collectionSlug: 'orders', depth: 1, sort: 'number', where: {} } }

const runsOf = async (payload: Payload, workflowId: number | string) => {
  const { docs } = await payload.find({
    collection: 'workflow-runs',
    depth: 0,
    pagination: false,
    sort: 'createdAt',
    where: { workflow: { equals: workflowId } },
  })
  return docs as Array<Record<string, any>>
}

const lastRunOf = async (payload: Payload, workflowId: number | string) => {
  const runs = await runsOf(payload, workflowId)
  expect(runs.length).toBeGreaterThan(0)
  return runs[runs.length - 1]
}

const stepOf = (run: Record<string, any>, slug: string): Record<string, any> =>
  (run.stepResults as Array<Record<string, any>>).find((result) => result.slug === slug)!

const userKey = (user: AnyUser) => ({ relationTo: user.collection, value: String(user.id) })

const reqAs = (payload: Payload, user?: AnyUser) => createLocalReq(user ? { user: user as never } : {}, payload)

const errorsOf = (error: unknown): string =>
  JSON.stringify((error as { data?: unknown }).data ?? (error as Error).message)

// A refused save names the `runAs` field: by its path for the admin form,
// and by its label in the message a toast or an API client shows.
const REFUSED_ON_RUN_AS = {
  data: { errors: [expect.objectContaining({ path: 'runAs' })] },
  message: 'The following field is invalid: Run As',
  name: 'ValidationError',
}

describe('a workflow\'s "Run as" setting', () => {
  let payload: Payload
  let shop: Shop

  beforeAll(async () => {
    payload = await startPayload()
    shop = await seedShop(payload)
  })

  describe('system', () => {
    it('reads and writes with full access, and records the mode on the run', async () => {
      const workflow = await createWorkflow(payload, {
        runAs: 'system',
        steps: [
          readOrders,
          { slug: 'create', type: 'create-document', dependsOn: ['read'], input: { collectionSlug: 'orders', data: { number: 'ORD-system', status: 'new' } } },
        ],
      })

      const result = await triggerWorkflowById(payload, String(workflow.id), 'manual')

      expect(result.status).toBe('triggered')
      const run = await lastRunOf(payload, workflow.id)
      expect(run.status).toBe('completed')
      expect(run.runAs).toBe('system')
      expect(run.runAsUser?.relationTo ?? null).toBeNull()
      expect(run.runAsUser?.value ?? null).toBeNull()
      const read = stepOf(run, 'read').output
      expect(read.docs.map((doc: any) => doc.number)).toEqual(['ORD-closed', 'ORD-open'])
      expect(read.docs[0].secret).toBe(ORDER_SECRET)
      expect(read.docs[0].customer.vat).toBe(CUSTOMER_VAT)
      expect(stepOf(run, 'create').status).toBe('succeeded')
      await payload.delete({ collection: 'orders', where: { number: { equals: 'ORD-system' } } })
    })

    it('is what a workflow stored without the setting runs as', async () => {
      const workflow = await createWorkflow(payload, { as: shop.editor, steps: [readOrders] })
      expect(workflow.runAs).toBe('author')
      // A workflow saved before the field existed has no value for it.
      await payload.db.updateOne({ id: workflow.id, collection: 'workflows', data: { runAs: null }, returning: false })
      expect((await payload.findByID({ collection: 'workflows', id: workflow.id, depth: 0 })).runAs ?? null).toBeNull()

      await triggerWorkflowById(payload, String(workflow.id), 'manual')

      const run = await lastRunOf(payload, workflow.id)
      expect(run.status).toBe('completed')
      expect(run.runAs).toBe('system')
      expect(stepOf(run, 'read').output.docs[0].secret).toBe(ORDER_SECRET)
    })

    it('is the default for a workflow that trusted code creates without a user', async () => {
      const workflow = await createWorkflow(payload, { steps: [readOrders] })

      expect(workflow.runAs).toBe('system')
      expect(workflow.runAsAuthor ?? null).toBeNull()
    })
  })

  describe('author', () => {
    it('reads with the author\'s access: field access at depth 0 and in a populated relationship', async () => {
      const workflow = await createWorkflow(payload, { as: shop.editor, steps: [readOrders] })
      expect(workflow.runAs).toBe('author')

      // Triggered by somebody else, who may read everything.
      await triggerWorkflowById(payload, String(workflow.id), 'manual', {}, await reqAs(payload, shop.admin))

      const run = await lastRunOf(payload, workflow.id)
      expect(run.status).toBe('completed')
      expect(run.runAs).toBe('author')
      expect(run.runAsUser).toMatchObject(userKey(shop.editor))
      const docs = stepOf(run, 'read').output.docs
      expect(docs.map((doc: any) => doc.number)).toEqual(['ORD-closed', 'ORD-open'])
      for (const doc of docs) {
        expect(doc).not.toHaveProperty('secret')
        expect(doc.customer.name).toBe('Ada')
        expect(doc.customer).not.toHaveProperty('vat')
      }
      expect(JSON.stringify(run)).not.toContain(ORDER_SECRET)
      expect(JSON.stringify(run)).not.toContain(CUSTOMER_VAT)
      expect(run.logs.map((log: any) => log.message).join('\n')).toContain(`Steps run as its author (users:${shop.editor.id})`)
    })

    it('applies a query constraint of the author\'s read access', async () => {
      const workflow = await createWorkflow(payload, { as: shop.viewer, steps: [readOrders] })

      await triggerWorkflowById(payload, String(workflow.id), 'manual')

      const run = await lastRunOf(payload, workflow.id)
      expect(stepOf(run, 'read').output.docs.map((doc: any) => doc.number)).toEqual(['ORD-open'])
    })

    it('fails a write the author may not make, with an error that names the mode and the user', async () => {
      const workflow = await createWorkflow(payload, {
        as: shop.editor,
        steps: [{ slug: 'create', type: 'create-document', input: { collectionSlug: 'orders', data: { number: 'ORD-denied' } } }],
      })

      const result = await triggerWorkflowById(payload, String(workflow.id), 'manual')

      expect(result.status).toBe('failed')
      const run = await lastRunOf(payload, workflow.id)
      expect(run.status).toBe('failed')
      const error = stepOf(run, 'create').error as string
      expect(error).toContain('Access denied')
      expect(error).toContain(`runs as its author (users:${shop.editor.id})`)
      expect(error).toContain('may not create documents in "orders"')
      expect((await payload.count({ collection: 'orders', where: { number: { equals: 'ORD-denied' } } })).totalDocs).toBe(0)
    })

    it('makes a write the author may make', async () => {
      const workflow = await createWorkflow(payload, {
        as: shop.admin,
        steps: [{ slug: 'create', type: 'create-document', input: { collectionSlug: 'orders', data: { number: 'ORD-by-admin', secret: 'x' } } }],
      })

      await triggerWorkflowById(payload, String(workflow.id), 'manual')

      const run = await lastRunOf(payload, workflow.id)
      expect(run.status).toBe('completed')
      expect(run.runAsUser).toMatchObject(userKey(shop.admin))
      await payload.delete({ collection: 'orders', where: { number: { equals: 'ORD-by-admin' } } })
    })

    it('runs as an author from another auth collection', async () => {
      const workflow = await createWorkflow(payload, {
        as: shop.member,
        steps: [readOrders, { slug: 'custom', type: 'custom-read-step', input: {} }],
      })
      expect(workflow.runAsAuthor).toMatchObject({ relationTo: 'members' })

      await triggerWorkflowById(payload, String(workflow.id), 'manual', {}, await reqAs(payload, shop.admin))

      const run = await lastRunOf(payload, workflow.id)
      expect(run.status).toBe('completed')
      expect(run.runAsUser).toMatchObject(userKey(shop.member))
      expect(stepOf(run, 'read').output.docs).toHaveLength(2)
      expect(stepOf(run, 'read').output.docs[0]).not.toHaveProperty('secret')
      expect(stepOf(run, 'custom').output.user).toBe(`members:${shop.member.id}`)
    })

    it('runs a scheduled workflow, which no user fires, as its author', async () => {
      const workflow = await createWorkflow(payload, {
        as: shop.editor,
        steps: [readOrders],
        triggers: [{ type: 'scheduled', schedule: '0 * * * *' }],
      })
      const triggerId = (workflow.triggers as any[]).map((trigger) => trigger?.id ?? trigger)[0]
      await payload.update({ collection: 'automation-triggers', id: triggerId, data: { lastFiredAt: '2026-03-01T10:00:00.000Z' } })

      await runScheduledTriggers(payload, { now: new Date('2026-03-01T11:00:05.000Z') })

      const run = await lastRunOf(payload, workflow.id)
      expect(run.status).toBe('completed')
      expect(run.runAsUser).toMatchObject(userKey(shop.editor))
      expect(stepOf(run, 'read').output.docs).toHaveLength(2)
      expect(stepOf(run, 'read').output.docs[0]).not.toHaveProperty('secret')
      await payload.update({ collection: 'workflows', id: workflow.id, data: { enabled: false } })
    })

    it('leaves the user of the request that fired the trigger as it was', async () => {
      const workflow = await createWorkflow(payload, {
        as: shop.editor,
        steps: [readOrders],
        triggers: [hookTrigger('articles', 'afterChange')],
      })
      const req = await reqAs(payload, shop.admin)

      await payload.create({ collection: 'articles', data: { title: 'by admin' }, req })

      expect((await lastRunOf(payload, workflow.id)).runAsUser).toMatchObject(userKey(shop.editor))
      expect(String(req.user?.id)).toBe(String(shop.admin.id))
      expect((req.user as AnyUser).role).toBe('admin')
      await payload.update({ collection: 'workflows', id: workflow.id, data: { enabled: false } })
    })
  })

  describe('trigger user', () => {
    it('reads and writes with the access of the user whose request fired the trigger', async () => {
      const target = await payload.create({ collection: 'orders', data: { number: 'ORD-target', status: 'open' } })
      const workflow = await createWorkflow(payload, {
        errorHandling: 'continue',
        runAs: 'trigger-user',
        steps: [
          { slug: 'read', type: 'read-document', input: { collectionSlug: 'orders', id: String(target.id) } },
          { slug: 'update', type: 'update-document', dependsOn: ['read'], input: { collectionSlug: 'orders', id: String(target.id), data: { status: 'updated' } } },
          { slug: 'delete', type: 'delete-document', dependsOn: ['update'], input: { collectionSlug: 'orders', id: String(target.id) } },
        ],
      })

      await triggerWorkflowById(payload, String(workflow.id), 'manual', {}, await reqAs(payload, shop.editor))

      const run = await lastRunOf(payload, workflow.id)
      expect(run.runAs).toBe('trigger-user')
      expect(run.runAsUser).toMatchObject(userKey(shop.editor))
      expect(stepOf(run, 'read').output.doc.number).toBe('ORD-target')
      expect(stepOf(run, 'update').status).toBe('succeeded')
      expect(stepOf(run, 'delete').status).toBe('failed')
      expect(stepOf(run, 'delete').error).toContain(`runs as the user who triggered it (users:${shop.editor.id})`)
      expect(stepOf(run, 'delete').error).toContain('may not delete documents in "orders"')
      expect((await payload.findByID({ collection: 'orders', id: target.id })).status).toBe('updated')

      // The same workflow, triggered by the admin, may delete.
      await triggerWorkflowById(payload, String(workflow.id), 'manual', {}, await reqAs(payload, shop.admin))
      const adminRun = await lastRunOf(payload, workflow.id)
      expect(adminRun.runAsUser).toMatchObject(userKey(shop.admin))
      expect(stepOf(adminRun, 'delete').status).toBe('succeeded')
    })

    it('runs with public access when a hook fires without a user', async () => {
      const workflow = await createWorkflow(payload, {
        errorHandling: 'continue',
        runAs: 'trigger-user',
        steps: [
          { slug: 'articles', type: 'read-document', input: { collectionSlug: 'articles', where: {} } },
          readOrders,
          { slug: 'one', type: 'read-document', input: { collectionSlug: 'orders', id: String(shop.openOrder.id) } },
        ],
        triggers: [hookTrigger('articles', 'afterChange')],
      })

      await payload.create({ collection: 'articles', data: { title: 'anonymous' } })

      const run = await lastRunOf(payload, workflow.id)
      expect(run.runAs).toBe('trigger-user')
      expect(run.runAsUser?.value ?? null).toBeNull()
      // Articles are public; orders are not.
      expect(stepOf(run, 'articles').output.docs.length).toBeGreaterThan(0)
      expect(stepOf(run, 'read').status).toBe('failed')
      expect(stepOf(run, 'read').error).toContain('nobody was logged in, so public access applies')
      expect(stepOf(run, 'one').status).toBe('failed')
      expect(JSON.stringify(run)).not.toContain(ORDER_SECRET)
      await payload.update({ collection: 'workflows', id: workflow.id, data: { enabled: false } })
    })

    it('runs as a user from another auth collection', async () => {
      const workflow = await createWorkflow(payload, {
        runAs: 'trigger-user',
        steps: [readOrders],
        triggers: [hookTrigger('articles', 'afterChange')],
      })

      await payload.create({ collection: 'articles', data: { title: 'by member' }, user: shop.member })

      const run = await lastRunOf(payload, workflow.id)
      expect(run.status).toBe('completed')
      expect(run.runAsUser).toMatchObject(userKey(shop.member))
      expect(stepOf(run, 'read').output.docs[0]).not.toHaveProperty('secret')
      await payload.update({ collection: 'workflows', id: workflow.id, data: { enabled: false } })
    })
  })

  describe('the trigger document', () => {
    const captureDoc: StepDef = {
      slug: 'capture',
      type: 'capture-step',
      input: { doc: '{{trigger.doc}}', previous: '{{trigger.previousDoc}}', secret: '{{trigger.doc.secret}}' },
    }

    const changeOrder = async (id: number | string, total: number) =>
      payload.update({ collection: 'orders', id, data: { total }, depth: 1, user: shop.admin })

    it('is reduced to what the run\'s user may read, also in a populated relationship', async () => {
      const asEditor = await createWorkflow(payload, {
        as: shop.editor,
        steps: [captureDoc],
        triggers: [hookTrigger('orders', 'afterChange')],
      })
      const asSystem = await createWorkflow(payload, {
        runAs: 'system',
        steps: [captureDoc],
        triggers: [hookTrigger('orders', 'afterChange')],
      })
      capturedInputs.length = 0

      await changeOrder(shop.openOrder.id, 11)

      const editorRun = await lastRunOf(payload, asEditor.id)
      expect(editorRun.status).toBe('completed')
      expect(editorRun.triggerData.doc.number).toBe('ORD-open')
      expect(editorRun.triggerData.doc).not.toHaveProperty('secret')
      expect(editorRun.triggerData.previousDoc).not.toHaveProperty('secret')
      expect(editorRun.triggerData.doc.customer.name).toBe('Ada')
      expect(editorRun.triggerData.doc.customer).not.toHaveProperty('vat')
      expect(JSON.stringify(editorRun)).not.toContain(ORDER_SECRET)
      expect(JSON.stringify(editorRun)).not.toContain(CUSTOMER_VAT)

      const systemRun = await lastRunOf(payload, asSystem.id)
      expect(systemRun.triggerData.doc.secret).toBe(ORDER_SECRET)
      expect(systemRun.triggerData.doc.customer.vat).toBe(CUSTOMER_VAT)

      // What the steps were handed at run time, not only what was stored.
      const editorInput = capturedInputs.find((input) => !('secret' in (input.doc ?? {})))
      expect(editorInput).toBeDefined()
      expect(editorInput!.secret).not.toBe(ORDER_SECRET)
      expect(capturedInputs.some((input) => input.doc?.secret === ORDER_SECRET)).toBe(true)

      for (const workflow of [asEditor, asSystem]) {
        await payload.update({ collection: 'workflows', id: workflow.id, data: { enabled: false } })
      }
    })

    it('keeps only the id of a document outside the user\'s query constraint, and of a deleted one', async () => {
      const asViewer = await createWorkflow(payload, {
        as: shop.viewer,
        steps: [captureDoc],
        triggers: [hookTrigger('orders', 'afterChange'), hookTrigger('orders', 'afterDelete')],
      })

      await changeOrder(shop.openOrder.id, 12)
      const openRun = await lastRunOf(payload, asViewer.id)
      expect(openRun.triggerData.doc.number).toBe('ORD-open')
      expect(openRun.triggerData.doc).not.toHaveProperty('secret')

      await changeOrder(shop.closedOrder.id, 21)
      const closedRun = await lastRunOf(payload, asViewer.id)
      expect(Object.keys(closedRun.triggerData.doc)).toEqual(['id'])
      expect(Object.keys(closedRun.triggerData.previousDoc)).toEqual(['id'])

      const doomed = await payload.create({ collection: 'orders', data: { number: 'ORD-doomed', secret: ORDER_SECRET, status: 'open' } })
      await payload.delete({ collection: 'orders', id: doomed.id, user: shop.admin })
      const deletedRun = await lastRunOf(payload, asViewer.id)
      expect(deletedRun.triggerData.id ?? deletedRun.triggerData.doc?.id).toBeDefined()
      expect(Object.keys(deletedRun.triggerData.doc)).toEqual(['id'])
      expect(JSON.stringify(deletedRun)).not.toContain(ORDER_SECRET)

      await payload.update({ collection: 'workflows', id: asViewer.id, data: { enabled: false } })
    })

    it('keeps the fields of a deleted document that field access allows, when read access is not a constraint', async () => {
      const asEditor = await createWorkflow(payload, {
        as: shop.editor,
        steps: [captureDoc],
        triggers: [hookTrigger('orders', 'afterDelete')],
      })
      const doomed = await payload.create({ collection: 'orders', data: { number: 'ORD-doomed-2', secret: ORDER_SECRET, status: 'open' } })

      await payload.delete({ collection: 'orders', id: doomed.id, user: shop.admin })

      const run = await lastRunOf(payload, asEditor.id)
      expect(run.triggerData.doc.number).toBe('ORD-doomed-2')
      expect(run.triggerData.doc).not.toHaveProperty('secret')
      await payload.update({ collection: 'workflows', id: asEditor.id, data: { enabled: false } })
    })

    it('hides a field from the trigger condition that the run\'s user may not read', async () => {
      const condition = `trigger.doc.secret = "${ORDER_SECRET}"`
      const asEditor = await createWorkflow(payload, {
        as: shop.editor,
        steps: [captureDoc],
        triggers: [hookTrigger('orders', 'afterChange', condition)],
      })
      const asAdmin = await createWorkflow(payload, {
        as: shop.admin,
        steps: [captureDoc],
        triggers: [hookTrigger('orders', 'afterChange', condition)],
      })

      await changeOrder(shop.openOrder.id, 13)

      expect(await runsOf(payload, asEditor.id)).toHaveLength(0)
      expect(await runsOf(payload, asAdmin.id)).toHaveLength(1)
      for (const workflow of [asEditor, asAdmin]) {
        await payload.update({ collection: 'workflows', id: workflow.id, data: { enabled: false } })
      }
    })
  })

  describe('custom steps', () => {
    it('get the run-as user and Local API options that honour it', async () => {
      const step: StepDef = { slug: 'custom', type: 'custom-read-step', input: {} }
      const asEditor = await createWorkflow(payload, { as: shop.editor, steps: [step] })
      const asSystem = await createWorkflow(payload, { runAs: 'system', steps: [step] })
      const asTrigger = await createWorkflow(payload, { runAs: 'trigger-user', steps: [step] })

      await triggerWorkflowById(payload, String(asEditor.id), 'manual', {}, await reqAs(payload, shop.admin))
      await triggerWorkflowById(payload, String(asSystem.id), 'manual', {}, await reqAs(payload, shop.admin))
      await triggerWorkflowById(payload, String(asTrigger.id), 'manual')

      const editorOutput = stepOf(await lastRunOf(payload, asEditor.id), 'custom').output
      expect(editorOutput).toMatchObject({
        mode: 'author',
        overrideAccess: false,
        requestUser: `users:${shop.editor.id}`,
        user: `users:${shop.editor.id}`,
      })
      expect(editorOutput.docs).toHaveLength(2)
      expect(editorOutput.docs[0]).not.toHaveProperty('secret')

      const systemOutput = stepOf(await lastRunOf(payload, asSystem.id), 'custom').output
      // Under system the step keeps the request that fired the trigger.
      expect(systemOutput).toMatchObject({ mode: 'system', overrideAccess: true, requestUser: `users:${shop.admin.id}`, user: null })
      expect(systemOutput.docs[0].secret).toBe(ORDER_SECRET)

      const anonymousRun = await lastRunOf(payload, asTrigger.id)
      expect(anonymousRun.status).toBe('failed')
      expect(stepOf(anonymousRun, 'custom').status).toBe('failed')
    })
  })

  describe('saving a workflow', () => {
    const save = (user: AnyUser, data: Record<string, unknown>) =>
      payload.create({
        collection: 'workflows',
        data: { _status: 'published', name: `saved-${uniqueId()}`, slug: `saved-${uniqueId()}`, ...data } as never,
        overrideAccess: false,
        user,
      })

    it('defaults to author, with the saving user as author, when created through the API', async () => {
      const workflow = await save(shop.admin, {})

      expect(workflow.runAs).toBe('author')
      expect(workflow.runAsAuthor).toMatchObject({ relationTo: 'users' })
      expect(String(workflow.runAsAuthor.value?.id ?? workflow.runAsAuthor.value)).toBe(String(shop.admin.id))
    })

    it('ignores an author sent with the request', async () => {
      const workflow = await save(shop.admin, { runAsAuthor: { relationTo: 'users', value: shop.viewer.id } })

      const stored = await payload.findByID({ collection: 'workflows', id: workflow.id, depth: 0 })
      expect(String(stored.runAsAuthor.value)).toBe(String(shop.admin.id))
    })

    it('refuses system on create and on update without the permission, also when another field is what changes', async () => {
      await expect(save(shop.admin, { runAs: 'system' })).rejects.toMatchObject(REFUSED_ON_RUN_AS)
      await save(shop.admin, { runAs: 'system' }).catch((error) => {
        expect(errorsOf(error)).toContain('not allowed to save a workflow that runs as system')
      })

      const authored = await save(shop.admin, {})
      await expect(payload.update({
        collection: 'workflows',
        id: authored.id,
        data: { runAs: 'system' },
        overrideAccess: false,
        user: shop.admin,
      })).rejects.toMatchObject(REFUSED_ON_RUN_AS)

      // A workflow that already runs as system: seeded, or stored before the setting existed.
      const system = await createWorkflow(payload, { runAs: 'system', steps: [] })
      const rename = payload.update({
        collection: 'workflows',
        id: system.id,
        data: { name: 'renamed' },
        overrideAccess: false,
        user: shop.admin,
      })
      await expect(rename).rejects.toMatchObject(REFUSED_ON_RUN_AS)
      await rename.catch((error) => {
        expect(errorsOf(error)).toContain('This workflow runs as system')
      })
      const unchanged = await payload.findByID({ collection: 'workflows', id: system.id, depth: 0 })
      expect(unchanged.name).not.toBe('renamed')
      expect(unchanged.runAs).toBe('system')

      // Taking it out of system in the same save is allowed.
      const taken = await payload.update({
        collection: 'workflows',
        id: system.id,
        data: { name: 'renamed', runAs: 'author' },
        depth: 0,
        overrideAccess: false,
        user: shop.admin,
      })
      expect(taken.name).toBe('renamed')
      expect(taken.runAs).toBe('author')
      expect(String(taken.runAsAuthor.value)).toBe(String(shop.admin.id))
    })

    it('makes the user who edits a workflow its author, and runs as that user from then on', async () => {
      const workflow = await createWorkflow(payload, { as: shop.admin, steps: [readOrders] })
      await triggerWorkflowById(payload, String(workflow.id), 'manual')
      expect(stepOf(await lastRunOf(payload, workflow.id), 'read').output.docs[0].secret).toBe(ORDER_SECRET)

      const edited = await payload.update({
        collection: 'workflows',
        id: workflow.id,
        data: { description: 'edited by the editor' },
        depth: 0,
        user: shop.editor,
      })
      expect(String(edited.runAsAuthor.value)).toBe(String(shop.editor.id))

      await triggerWorkflowById(payload, String(workflow.id), 'manual')
      const run = await lastRunOf(payload, workflow.id)
      expect(run.runAsUser).toMatchObject(userKey(shop.editor))
      expect(stepOf(run, 'read').output.docs[0]).not.toHaveProperty('secret')

      // Trusted code that edits it without a user leaves the author alone.
      const untouched = await payload.update({ collection: 'workflows', id: workflow.id, data: { description: 'by code' }, depth: 0 })
      expect(untouched.runAs).toBe('author')
      expect(String(untouched.runAsAuthor.value)).toBe(String(shop.editor.id))
    })

    it('refuses a change to a step or trigger of a workflow the user could not save', async () => {
      const step: StepDef = { slug: 'read', type: 'read-document', input: { collectionSlug: 'orders', where: {} } }
      const idsOf = (workflow: Record<string, any>) => ({
        step: (workflow.steps as any[]).map((entry) => entry.step?.id ?? entry.step)[0],
        trigger: (workflow.triggers as any[]).map((trigger) => trigger?.id ?? trigger)[0],
      })
      const change = (collection: 'automation-steps' | 'automation-triggers', id: number | string, user: AnyUser) =>
        payload.update({ collection, id, data: { description: `changed by ${String(user.id)}` }, overrideAccess: false, user })
      const secondAdmin = await payload.create({
        collection: 'users',
        data: { email: `second-${uniqueId()}@example.com`, password: 'test-password', role: 'admin' },
      })
      const second: AnyUser = { ...(secondAdmin as unknown as AnyUser), collection: 'users' }

      // A system workflow: its step decides what happens with full access.
      const system = idsOf(await createWorkflow(payload, { runAs: 'system', steps: [step] }))
      await expect(change('automation-steps', system.step, shop.admin)).rejects.toThrow(/runs as system/)
      await expect(change('automation-triggers', system.trigger, shop.admin)).rejects.toThrow(/runs as system/)

      // An author workflow: only its author may change what it does.
      const authored = await createWorkflow(payload, { as: shop.admin, steps: [step] })
      const mine = idsOf(authored)
      await expect(change('automation-steps', mine.step, second)).rejects.toThrow(/access of its author/)
      await expect(change('automation-triggers', mine.trigger, second)).rejects.toThrow(/access of its author/)
      await change('automation-steps', mine.step, shop.admin)
      await change('automation-triggers', mine.trigger, shop.admin)

      // Saving the workflow makes the second admin its author, and lifts the refusal.
      await payload.update({ collection: 'workflows', id: authored.id, data: { description: 'taken over' }, overrideAccess: false, user: second })
      await change('automation-steps', mine.step, second)
      await expect(change('automation-steps', mine.step, shop.admin)).rejects.toThrow(/access of its author/)

      // A trigger-user workflow, and a step no workflow uses, are not guarded.
      const byTrigger = idsOf(await createWorkflow(payload, { runAs: 'trigger-user', steps: [step] }))
      await change('automation-steps', byTrigger.step, second)
      const unused = await payload.create({ collection: 'automation-steps', data: { name: 'unused', config: {}, type: 'read-document' } })
      await change('automation-steps', unused.id, second)
    })

    it('refuses author without a user to be the author', async () => {
      await expect(payload.create({
        collection: 'workflows',
        data: { _status: 'published', name: 'no author', slug: `no-author-${uniqueId()}`, runAs: 'author' } as never,
      })).rejects.toMatchObject(REFUSED_ON_RUN_AS)
    })

    it('refuses trigger user together with a scheduled or webhook trigger', async () => {
      const scheduled: TriggerDef = { type: 'scheduled', schedule: '0 * * * *' }
      const webhook: TriggerDef = { type: 'webhook', webhookPath: `hook-${uniqueId()}`, webhookSecret: 'a-secret' }
      for (const trigger of [scheduled, webhook]) {
        const attempt = createWorkflow(payload, { runAs: 'trigger-user', steps: [], triggers: [trigger] })
        await expect(attempt).rejects.toMatchObject(REFUSED_ON_RUN_AS)
        await attempt.catch((error) => {
          expect(errorsOf(error)).toContain('cannot run as the trigger user with a scheduled or webhook trigger')
        })
      }

      // Switching an existing workflow with such a trigger to trigger user.
      const authored = await createWorkflow(payload, { as: shop.admin, steps: [], triggers: [scheduled] })
      await expect(payload.update({
        collection: 'workflows',
        id: authored.id,
        data: { runAs: 'trigger-user' },
        user: shop.admin,
      })).rejects.toMatchObject(REFUSED_ON_RUN_AS)

      // Turning the trigger of a trigger-user workflow into a scheduled one.
      const byTrigger = await createWorkflow(payload, { runAs: 'trigger-user', steps: [] })
      const triggerId = (byTrigger.triggers as any[]).map((trigger) => trigger?.id ?? trigger)[0]
      await expect(payload.update({
        collection: 'automation-triggers',
        id: triggerId,
        data: { type: 'scheduled', schedule: '0 * * * *' },
      })).rejects.toMatchObject({
        data: { errors: [expect.objectContaining({ path: 'type' })] },
        message: 'The following field is invalid: Type',
      })
    })
  })

  describe('retrying a run', () => {
    it('acts as the user recorded on the original run, loaded again, and fails cleanly once that user is gone', async () => {
      const temp = await payload.create({
        collection: 'users',
        data: { email: `temp-${uniqueId()}@example.com`, password: 'test-password', role: 'editor' },
      })
      const tempUser: AnyUser = { ...(temp as unknown as AnyUser), collection: 'users' }
      const workflow = await createWorkflow(payload, {
        runAs: 'trigger-user',
        steps: [readOrders, { slug: 'fail', type: 'failing-step', dependsOn: ['read'], input: {} }],
      })
      failingShouldFail = true
      await triggerWorkflowById(payload, String(workflow.id), 'manual', {}, await reqAs(payload, tempUser))
      const failed = await lastRunOf(payload, workflow.id)
      expect(failed.status).toBe('failed')
      failingShouldFail = false

      // The role changed since the original run; the retry uses the account as it is now.
      await payload.update({ collection: 'users', id: temp.id, data: { role: 'viewer' } })
      const retried = await retryWorkflowRun(payload, failed.id, { req: await reqAs(payload, shop.admin) }) as Record<string, any>
      expect(retried.status).toBe('completed')
      expect(retried.runAs).toBe('trigger-user')
      expect(retried.runAsUser).toMatchObject(userKey(tempUser))
      expect(stepOf(retried, 'read').output.docs.map((doc: any) => doc.number)).toEqual(['ORD-open'])

      await payload.delete({ collection: 'users', id: temp.id })
      const orphaned = await retryWorkflowRun(payload, failed.id) as Record<string, any>
      expect(orphaned.status).toBe('failed')
      expect(orphaned.error).toContain(`runs as the user who triggered it (users:${temp.id})`)
      expect(orphaned.error).toContain('no longer exists')
      expect(orphaned.stepResults.every((result: any) => result.status === 'pending')).toBe(true)
    })

    it('does not reuse step outputs that another user read', async () => {
      const workflow = await createWorkflow(payload, {
        as: shop.admin,
        steps: [readOrders, { slug: 'fail', type: 'failing-step', dependsOn: ['read'], input: {} }],
      })
      failingShouldFail = true
      await triggerWorkflowById(payload, String(workflow.id), 'manual')
      const failed = await lastRunOf(payload, workflow.id)
      expect(stepOf(failed, 'read').output.docs[0].secret).toBe(ORDER_SECRET)
      failingShouldFail = false

      await payload.update({ collection: 'workflows', id: workflow.id, data: { description: 'now the editor\'s' }, user: shop.editor })
      const retried = await retryWorkflowRun(payload, failed.id, { resumeFromFailedStep: true }) as Record<string, any>

      expect(retried.status).toBe('completed')
      expect(retried.runAsUser).toMatchObject(userKey(shop.editor))
      expect(stepOf(retried, 'read').output.docs[0]).not.toHaveProperty('secret')
      expect(JSON.stringify(retried)).not.toContain(ORDER_SECRET)
    })
  })
})

describe('"Run as" with the permission to save system workflows', () => {
  it('lets only the users the host allows save a workflow that runs as system', async () => {
    const payload = await startPayload({
      runAs: { allowSystem: ({ req }) => roleOf(req) === 'admin' },
    })
    const shop = await seedShop(payload)
    const data = () => ({ name: `system-${uniqueId()}`, slug: `system-${uniqueId()}`, runAs: 'system' }) as never

    const created = await payload.create({ collection: 'workflows', data: data(), overrideAccess: false, user: shop.admin })
    expect(created.runAs).toBe('system')
    await expect(payload.create({ collection: 'workflows', data: data(), overrideAccess: false, user: shop.editor }))
      .rejects.toThrow()

    const renamed = await payload.update({
      collection: 'workflows',
      id: created.id,
      data: { name: 'renamed by admin' },
      overrideAccess: false,
      user: shop.admin,
    })
    expect(renamed.name).toBe('renamed by admin')
    expect(renamed.runAs).toBe('system')
    // The editor passes neither the collection's access nor the permission;
    // with access control off for the collection, the permission still refuses.
    await expect(payload.update({
      collection: 'workflows',
      id: created.id,
      data: { name: 'renamed by editor' },
      overrideAccess: false,
      user: shop.editor,
    })).rejects.toThrow()
  })
})

describe('"Run as" in queue mode', () => {
  let payload: Payload
  let shop: Shop

  beforeAll(async () => {
    payload = await startPayload({ execution: { mode: 'queue' } })
    shop = await seedShop(payload)
  })

  it('stores who the run acts as when it is queued, and loads that user when the steps run', async () => {
    const temp = await payload.create({
      collection: 'users',
      data: { email: `queued-${uniqueId()}@example.com`, password: 'test-password', role: 'admin' },
    })
    const tempUser: AnyUser = { ...(temp as unknown as AnyUser), collection: 'users' }
    const workflow = await createWorkflow(payload, { runAs: 'trigger-user', steps: [readOrders] })

    await triggerWorkflowById(payload, String(workflow.id), 'manual', {}, await reqAs(payload, tempUser))
    const queued = await lastRunOf(payload, workflow.id)
    expect(queued.status).toBe('pending')
    expect(queued.runAs).toBe('trigger-user')
    expect(queued.runAsUser).toMatchObject(userKey(tempUser))

    // Demoted while the run waits: the steps act on the account as it is when they run.
    await payload.update({ collection: 'users', id: temp.id, data: { role: 'editor' } })
    await payload.jobs.run()

    const run = await lastRunOf(payload, workflow.id)
    expect(run.status).toBe('completed')
    expect(run.runAsUser).toMatchObject(userKey(tempUser))
    expect(stepOf(run, 'read').output.docs).toHaveLength(2)
    expect(stepOf(run, 'read').output.docs[0]).not.toHaveProperty('secret')
    expect(JSON.stringify(run)).not.toContain(ORDER_SECRET)
  })

  it('fails the run without running a step when the trigger user was deleted in the meantime', async () => {
    const temp = await payload.create({
      collection: 'users',
      data: { email: `gone-${uniqueId()}@example.com`, password: 'test-password', role: 'admin' },
    })
    const workflow = await createWorkflow(payload, { runAs: 'trigger-user', steps: [readOrders] })
    await triggerWorkflowById(payload, String(workflow.id), 'manual', {}, await reqAs(payload, { ...(temp as unknown as AnyUser), collection: 'users' }))

    await payload.delete({ collection: 'users', id: temp.id })
    await payload.jobs.run()

    const run = await lastRunOf(payload, workflow.id)
    expect(run.status).toBe('failed')
    expect(run.error).toContain('no longer exists')
    expect(run.error).toContain(`users:${temp.id}`)
    expect(stepOf(run, 'read').status).toBe('pending')
    expect(JSON.stringify(run)).not.toContain(ORDER_SECRET)
  })

  it('fails the run when the author was deleted in the meantime', async () => {
    const temp = await payload.create({
      collection: 'users',
      data: { email: `author-${uniqueId()}@example.com`, password: 'test-password', role: 'admin' },
    })
    const workflow = await createWorkflow(payload, {
      as: { ...(temp as unknown as AnyUser), collection: 'users' },
      steps: [readOrders],
    })
    await triggerWorkflowById(payload, String(workflow.id), 'manual')
    expect((await lastRunOf(payload, workflow.id)).runAsUser).toMatchObject({ relationTo: 'users', value: String(temp.id) })

    await payload.delete({ collection: 'users', id: temp.id })
    await payload.jobs.run()

    const run = await lastRunOf(payload, workflow.id)
    expect(run.status).toBe('failed')
    // SQL adapters remove the relationship with the user; MongoDB keeps a dangling id.
    expect(run.error).toMatch(/no longer exists|has no author on record/)
    expect(stepOf(run, 'read').status).toBe('pending')

    // And a run triggered after the deletion fails the same way, right away.
    const later = await triggerWorkflowById(payload, String(workflow.id), 'manual')
    expect(later.status).toBe('failed')
    expect(later.error).toMatch(/no longer exists|has no author on record/)
    expect((await lastRunOf(payload, workflow.id)).status).toBe('failed')
  })

  it('reduces the stored trigger document to what the author may read when the run is queued', async () => {
    const workflow = await createWorkflow(payload, {
      as: shop.editor,
      steps: [{ slug: 'capture', type: 'capture-step', input: { doc: '{{trigger.doc}}' } }],
      triggers: [hookTrigger('orders', 'afterChange')],
    })
    capturedInputs.length = 0

    await payload.update({ collection: 'orders', id: shop.openOrder.id, data: { total: 99 }, user: shop.admin })

    const queued = await lastRunOf(payload, workflow.id)
    expect(queued.status).toBe('pending')
    expect(queued.triggerData.doc.number).toBe('ORD-open')
    expect(JSON.stringify(queued)).not.toContain(ORDER_SECRET)

    await payload.jobs.run()
    expect((await lastRunOf(payload, workflow.id)).status).toBe('completed')
    expect(capturedInputs).toHaveLength(1)
    expect(capturedInputs[0].doc.number).toBe('ORD-open')
    expect(capturedInputs[0].doc).not.toHaveProperty('secret')
  })
})

describe('"Run as" under a field policy', () => {
  it('keeps the field policy as the ceiling in every mode', async () => {
    const payload = await startPayload({
      fieldPolicy: { collections: { orders: { allow: ['number', 'status', 'secret'] }, customers: { deny: ['name'] } } },
    })
    const shop = await seedShop(payload)
    const read: StepDef = { slug: 'read', type: 'read-document', input: { collectionSlug: 'orders', depth: 1, id: String(shop.openOrder.id) } }
    const asSystem = await createWorkflow(payload, { runAs: 'system', steps: [read] })
    const asAdmin = await createWorkflow(payload, { as: shop.admin, steps: [read] })
    const asEditor = await createWorkflow(payload, { as: shop.editor, steps: [read] })

    for (const workflow of [asSystem, asAdmin, asEditor]) {
      await triggerWorkflowById(payload, String(workflow.id), 'manual')
    }

    // System and an admin may read everything; the policy still removes
    // what it does not allow (`total`, `customer`).
    for (const workflow of [asSystem, asAdmin]) {
      const doc = stepOf(await lastRunOf(payload, workflow.id), 'read').output.doc
      expect(Object.keys(doc).sort()).toEqual(['createdAt', 'id', 'number', 'secret', 'status', 'updatedAt'])
    }
    // The editor's access removes `secret` first, although the policy allows it.
    const editorDoc = stepOf(await lastRunOf(payload, asEditor.id), 'read').output.doc
    expect(Object.keys(editorDoc).sort()).toEqual(['createdAt', 'id', 'number', 'status', 'updatedAt'])
  })
})

describe('"Run as" of seeded workflows', () => {
  it('defaults to system, accepts trigger-user, and rejects author and trigger-user without a user', async () => {
    const step = { name: 'Read', slug: 'read', type: 'read-document', input: { collectionSlug: 'orders', where: {} } }
    const manual = [{ type: 'manual' }]
    const payload = await startPayload({}, [
      { name: 'Plain', slug: 'seed-plain', steps: [step], triggers: manual },
      { name: 'Trigger user', slug: 'seed-trigger-user', runAs: 'trigger-user', steps: [step], triggers: manual },
      { name: 'Author', slug: 'seed-author', runAs: 'author' as never, steps: [step], triggers: manual },
      {
        name: 'Scheduled trigger user',
        slug: 'seed-scheduled',
        runAs: 'trigger-user',
        steps: [step],
        triggers: [{ type: 'scheduled', parameters: { schedule: '0 * * * *' } }],
      },
    ])
    const shop = await seedShop(payload)

    const { docs } = await payload.find({ collection: 'workflows', depth: 0, pagination: false })
    const bySlug = new Map(docs.map((doc) => [doc.slug, doc]))
    expect([...bySlug.keys()].sort()).toEqual(['seed-plain', 'seed-trigger-user'])
    expect(bySlug.get('seed-plain')!.runAs).toBe('system')
    expect(bySlug.get('seed-plain')!.runAsAuthor ?? null).toBeNull()
    expect(bySlug.get('seed-trigger-user')!.runAs).toBe('trigger-user')
    // Nothing of the rejected definitions is left behind.
    expect((await payload.count({ collection: 'automation-triggers' })).totalDocs).toBe(2)

    await triggerWorkflowById(payload, String(bySlug.get('seed-plain')!.id), 'manual')
    const run = await lastRunOf(payload, bySlug.get('seed-plain')!.id)
    expect(run.runAs).toBe('system')
    expect(stepOf(run, 'read').output.docs[0].secret).toBe(ORDER_SECRET)
    expect(shop.admin.id).toBeDefined()
  })
})
