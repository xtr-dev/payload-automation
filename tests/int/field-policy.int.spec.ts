import fs from 'fs'
import os from 'os'
import path from 'path'
import { type Config, getPayload, type Payload, type TaskConfig } from 'payload'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { WorkflowsPluginConfig } from '../../src/plugin/config-types.js'

import { applyFieldPolicy, retryWorkflowRun } from '../../src/exports/server.js'
import { CreateDocumentStepTask, ReadDocumentStepTask } from '../../src/steps/index.js'
import { getPluginLogger } from '../../src/plugin/logger.js'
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

// Values that must never show up where the policy removes them. Each is
// unique, so a search through serialized data cannot match anything else.
const ACCESS_TOKEN = 'tok_access_8c41d7'
const INTERNAL_NOTE = 'note_internal_19ab'
const VAT_NUMBER = 'vat_NL_552e90'
const SIGNED_URL = 'signed_url_7f3c21'
const ORDER_SECRETS = [ACCESS_TOKEN, INTERNAL_NOTE]

const mediaDir = path.join(os.tmpdir(), `payload-automation-policy-media-${uniqueId()}`)

/**
 * Collections in which one document reaches another in every way Payload
 * offers. `orders` holds the secrets; `payments` points at orders through a
 * single, a hasMany and a polymorphic relationship, inside an array and
 * inside blocks, and has an upload; `customers` has a join over its orders.
 * `orders` and `customers` point at each other.
 */
const withShop: NonNullable<Config['plugins']>[number] = (config) => ({
  ...config,
  collections: [
    ...(config.collections ?? []),
    {
      slug: 'orders',
      fields: [
        { name: 'number', type: 'text' },
        { name: 'status', type: 'text' },
        { name: 'accessToken', type: 'text', access: { read: () => false } },
        { name: 'internalNote', type: 'text' },
        { name: 'customer', type: 'relationship', relationTo: 'customers' },
      ],
    },
    {
      slug: 'customers',
      fields: [
        { name: 'name', type: 'text' },
        { name: 'vatNumber', type: 'text' },
        { name: 'lastOrder', type: 'relationship', relationTo: 'orders' },
        { name: 'orders', type: 'join', collection: 'orders', on: 'customer' },
      ],
    },
    {
      slug: 'payments',
      fields: [
        { name: 'amount', type: 'number' },
        { name: 'order', type: 'relationship', relationTo: 'orders' },
        { name: 'related', type: 'relationship', hasMany: true, relationTo: 'orders' },
        { name: 'subject', type: 'relationship', relationTo: ['orders', 'customers'] },
        { name: 'receipt', type: 'upload', relationTo: 'media' },
        // Named `linkedOrder` because Postgres already has an index on a row's
        // `_order` column that a field called `order` would collide with.
        { name: 'lines', type: 'array', fields: [{ name: 'linkedOrder', type: 'relationship', relationTo: 'orders' }] },
        {
          name: 'layout',
          type: 'blocks',
          blocks: [
            { slug: 'orderBlock', fields: [{ name: 'linkedOrder', type: 'relationship', relationTo: 'orders' }] },
            { slug: 'noteBlock', fields: [{ name: 'text', type: 'text' }] },
          ],
        },
      ],
    },
    {
      slug: 'media',
      fields: [{ name: 'signedUrl', type: 'text' }],
      upload: { staticDir: mediaDir },
    },
    { slug: 'notes', fields: [{ name: 'text', type: 'text' }, { name: 'order', type: 'relationship', relationTo: 'orders' }] },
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

// A custom step that returns orders it read itself, cleaned with the helper.
const customOrdersTask: TaskConfig<string> = {
  slug: 'custom-orders-step',
  label: 'Custom orders',
  handler: async ({ req }) => {
    const { docs } = await req.payload.find({ collection: 'orders', depth: 0, req, showHiddenFields: true })
    return { output: { cleaned: applyFieldPolicy(req.payload, { collection: 'orders' }, docs), raw: docs }, state: 'succeeded' }
  },
}

const denyPolicy: Partial<WorkflowsPluginConfig> = {
  redactFields: {
    collections: { customers: ['vatNumber'], media: ['signedUrl'], orders: ['accessToken', 'internalNote'] },
    hideFromExpressions: true,
  },
}

const allowPolicy: Partial<WorkflowsPluginConfig> = {
  fieldPolicy: {
    collections: {
      customers: { deny: ['vatNumber'] },
      media: { deny: ['signedUrl'] },
      orders: { allow: ['number', 'customer'] },
    },
  },
}

type StoredRun = {
  context?: Record<string, any>
  id: number | string
  logs?: Array<{ level: string; message: string }>
  outputs?: Record<string, any>
  status: string
  stepResults?: Array<{ input?: Record<string, any>; output?: Record<string, any>; slug: string; status: string }>
  triggerData?: Record<string, any>
}

type StepDefinition = {
  condition?: string
  config: Record<string, unknown>
  dependsOn?: string[]
  slug: string
  type: string
}

describe('field policy', () => {
  let dbFile: string
  let payload: Payload

  const init = async (pluginOptions: Partial<WorkflowsPluginConfig>, reuseDbFile?: string) => {
    dbFile = reuseDbFile ?? path.join(os.tmpdir(), `payload-automation-policy-${uniqueId()}.db`)
    payload = await getPayload({
      config: buildTestConfig({
        dbFile,
        // Kept so that the input and the logged output of a finished step
        // job can be inspected.
        jobs: { deleteJobOnComplete: false, tasks: [] },
        pluginOptions: {
          collectionTriggers: { orders: true, payments: true, posts: true },
          steps: [
            noopTask,
            captureTask,
            failingTask,
            customOrdersTask,
            ReadDocumentStepTask,
            CreateDocumentStepTask,
          ],
          ...pluginOptions,
        },
        // The shop collections have to exist before the workflows plugin
        // registers its trigger hooks on them.
        prePlugins: [withShop],
      }),
      key: uniqueId(),
    })
    capturedInputs.length = 0
    failingShouldFail = false
  }

  afterEach(async () => {
    await payload?.destroy()
    removeDbFile(dbFile)
    fs.rmSync(mediaDir, { force: true, recursive: true })
  })

  /** A workflow on `collection` afterChange (create only) with the given steps. */
  const createWorkflow = async (
    collection: string,
    steps: StepDefinition[],
    options: { condition?: string; errorHandling?: 'continue' | 'stop' } = {},
  ) => {
    const trigger = await payload.create({
      collection: 'automation-triggers',
      data: {
        name: `${collection} afterChange`,
        type: 'collection-hook',
        collectionSlug: collection,
        condition: options.condition ?? 'trigger.operation = "create"',
        hook: 'afterChange',
      },
    })
    const stepIds: Array<number | string> = []
    for (const step of steps) {
      const created = await payload.create({
        collection: 'automation-steps',
        data: { name: step.slug, type: step.type, config: step.config },
      })
      stepIds.push(created.id)
    }
    return payload.create({
      collection: 'workflows',
      data: {
        _status: 'published',
        name: `on ${collection}`,
        slug: `on-${collection}-${uniqueId()}`,
        errorHandling: options.errorHandling ?? 'stop',
        triggers: [trigger.id],
        steps: steps.map((step, index) => ({
          condition: step.condition,
          dependencies: (step.dependsOn ?? []).map((slug) => ({ slug })),
          slug: step.slug,
          step: stepIds[index],
          stepName: step.slug,
        })),
      },
    })
  }

  /** A customer, an order of that customer and a payment that reaches the order in every way. */
  const createShop = async (paymentDepth = 0) => {
    const customer = await payload.create({ collection: 'customers', data: { name: 'Ada', vatNumber: VAT_NUMBER } })
    const order = await payload.create({
      collection: 'orders',
      data: {
        number: 'ORD-1',
        accessToken: ACCESS_TOKEN,
        customer: customer.id,
        internalNote: INTERNAL_NOTE,
        status: 'paid',
      },
      depth: 0,
    })
    await payload.update({ collection: 'customers', id: customer.id, data: { lastOrder: order.id }, depth: 0 })
    const receipt = await payload.create({
      collection: 'media',
      data: { signedUrl: SIGNED_URL },
      file: { name: `receipt-${uniqueId()}.txt`, data: Buffer.from('receipt'), mimetype: 'text/plain', size: 7 },
    })
    const payment = await payload.create({
      collection: 'payments',
      data: {
        amount: 25,
        layout: [
          { blockType: 'orderBlock', linkedOrder: order.id },
          { blockType: 'noteBlock', text: 'paid in full' },
        ],
        lines: [{ linkedOrder: order.id }, { linkedOrder: order.id }],
        order: order.id,
        receipt: receipt.id,
        related: [order.id],
        subject: { relationTo: 'orders', value: order.id },
      },
      depth: paymentDepth,
    })
    return { customer, order, payment }
  }

  const findRuns = async (): Promise<StoredRun[]> => {
    const { docs } = await payload.find({ collection: 'workflow-runs', depth: 0, pagination: false, sort: 'createdAt' })
    return docs as unknown as StoredRun[]
  }

  /** Everything the plugin stored about its runs and their step jobs, as one string. */
  const storedText = async (): Promise<string> => {
    const runs = await payload.find({ collection: 'workflow-runs', depth: 0, pagination: false })
    const jobs = await payload.find({ collection: 'payload-jobs', depth: 0, pagination: false })
    return JSON.stringify([runs.docs, jobs.docs])
  }

  const expectNoneStored = async (secrets: string[]) => {
    const stored = await storedText()
    for (const secret of secrets) {
      expect(stored).not.toContain(secret)
    }
  }

  /** Fires a posts afterChange trigger and, in queue mode, runs the queued run. */
  const firePostsTrigger = async (queued: boolean) => {
    await payload.create({ collection: 'posts', data: {} })
    if (queued) {
      await payload.jobs.run()
    }
  }

  /** read a payment at depth 1 → capture what expressions get from it → copy the token into a note. */
  const probeSteps = (paymentId: number | string): StepDefinition[] => [
    {
      slug: 'read-payment',
      type: ReadDocumentStepTask.slug,
      config: { id: String(paymentId), collectionSlug: 'payments', depth: 1 },
    },
    {
      slug: 'capture',
      type: captureTask.slug,
      config: {
        order: '{{steps.`read-payment`.output.doc.order}}',
        token: '{{steps.`read-payment`.output.doc.order.accessToken}}',
        tokenFromList: '{{steps.`read-payment`.output.docs[0].order.accessToken}}',
      },
      dependsOn: ['read-payment'],
    },
    {
      slug: 'copy',
      type: CreateDocumentStepTask.slug,
      config: {
        collectionSlug: 'notes',
        data: { order: '{{steps.`read-payment`.output.doc.order.id}}', text: '{{steps.`read-payment`.output.doc.order.accessToken}}' },
      },
      dependsOn: ['read-payment'],
    },
  ]

  describe.each([
    ['inline', {}],
    ['queue', { execution: { mode: 'queue' as const } }],
  ])('a document reached through a relationship (%s mode)', (mode, execution) => {
    const queued = mode === 'queue'

    it.each([
      ['a denylist with hideFromExpressions', denyPolicy],
      ['an allowlist', allowPolicy],
    ])('with %s, keeps the nested order field out of the step output, the run, the job log and later steps', async (_name, policy) => {
      await init({ ...policy, ...execution })
      const { order, payment } = await createShop()
      await createWorkflow('posts', probeSteps(payment.id))

      await firePostsTrigger(queued)

      const run = (await findRuns()).at(-1)!
      expect(run.status).toBe('completed')
      // Step output: the nested order is there, without the field.
      const readOutput = run.stepResults?.find((result) => result.slug === 'read-payment')?.output
      expect(readOutput?.doc.order.number).toBe('ORD-1')
      expect(readOutput?.doc.order).not.toHaveProperty('accessToken')
      expect(readOutput?.docs[0].order).not.toHaveProperty('accessToken')
      expect(run.context?.steps['read-payment'].output.doc.order).not.toHaveProperty('accessToken')
      expect(run.outputs?.['read-payment'].doc.order).not.toHaveProperty('accessToken')
      // A later step: neither the whole order nor the named field carries it.
      expect(capturedInputs).toHaveLength(1)
      expect(capturedInputs[0].order.number).toBe('ORD-1')
      expect(JSON.stringify(capturedInputs[0])).not.toContain(ACCESS_TOKEN)
      // And it cannot be copied into another document.
      const { docs: notes } = await payload.find({ collection: 'notes', depth: 0 })
      expect(notes).toHaveLength(1)
      expect(String(notes[0].order)).toBe(String(order.id))
      expect(notes[0].text ?? null).toBeNull()
      // The run record and the step jobs (input and logged output).
      await expectNoneStored(ORDER_SECRETS)
      // The document itself is untouched.
      const stored = await payload.findByID({ collection: 'orders', id: order.id, showHiddenFields: true })
      expect(stored.accessToken).toBe(ACCESS_TOKEN)
    })

    it('follows hasMany, polymorphic, array, blocks, upload and join fields, and a circle of relationships', async () => {
      await init({ ...denyPolicy, ...execution })
      const { customer, payment } = await createShop()
      await createWorkflow('posts', [
        {
          slug: 'read-payment',
          type: ReadDocumentStepTask.slug,
          // Deep enough to come back to the order through its customer:
          // payment → order → customer → lastOrder → customer.
          config: { id: String(payment.id), collectionSlug: 'payments', depth: 4 },
        },
        {
          slug: 'read-customer',
          type: ReadDocumentStepTask.slug,
          config: { collectionSlug: 'customers', depth: 2, where: { id: { equals: customer.id } } },
        },
      ])

      await firePostsTrigger(queued)

      const run = (await findRuns()).at(-1)!
      expect(run.status).toBe('completed')
      const doc = run.stepResults?.find((result) => result.slug === 'read-payment')?.output?.doc
      // Every way to the order was populated, and the rest of each order is kept.
      expect(doc.order.number).toBe('ORD-1')
      expect(doc.related[0].number).toBe('ORD-1')
      expect(doc.subject).toMatchObject({ relationTo: 'orders', value: { number: 'ORD-1' } })
      expect(doc.lines.map((line: any) => line.linkedOrder.number)).toEqual(['ORD-1', 'ORD-1'])
      expect(doc.layout[0]).toMatchObject({ blockType: 'orderBlock', linkedOrder: { number: 'ORD-1' } })
      expect(doc.layout[1]).toMatchObject({ blockType: 'noteBlock', text: 'paid in full' })
      expect(doc.receipt.filename).toContain('receipt-')
      // The circle: the order's customer, that customer's last order, its customer again.
      expect(doc.order.customer.name).toBe('Ada')
      expect(doc.order.customer.lastOrder.number).toBe('ORD-1')
      expect(doc.order.customer.lastOrder.customer.name).toBe('Ada')
      // The join on the customer holds the order.
      const customerDoc = run.stepResults?.find((result) => result.slug === 'read-customer')?.output?.doc
      expect(customerDoc.orders.docs[0].number).toBe('ORD-1')

      await expectNoneStored([...ORDER_SECRETS, VAT_NUMBER, SIGNED_URL])
    })

    it('with hiddenFields, follows relationships too', async () => {
      await init({ redactFields: { hiddenFields: true }, ...execution })
      const { payment } = await createShop()
      await createWorkflow('posts', probeSteps(payment.id))

      await firePostsTrigger(queued)

      const run = (await findRuns()).at(-1)!
      expect(run.status).toBe('completed')
      const readOutput = run.stepResults?.find((result) => result.slug === 'read-payment')?.output
      // `accessToken` has read access control; `internalNote` has none and stays.
      expect(readOutput?.doc.order).not.toHaveProperty('accessToken')
      expect(readOutput?.doc.order.internalNote).toBe(INTERNAL_NOTE)
      expect(JSON.stringify(capturedInputs)).not.toContain(ACCESS_TOKEN)
      await expectNoneStored([ACCESS_TOKEN])
    })

    it('cleans an order populated into the trigger document of another collection', async () => {
      await init({ ...allowPolicy, ...execution })
      await createWorkflow('payments', [
        {
          slug: 'capture',
          type: captureTask.slug,
          config: {
            order: '{{trigger.doc.order}}',
            token: '{{trigger.doc.order.accessToken}}',
            trigger: '{{trigger}}',
          },
        },
      ])

      // The Local API populates the created payment before the hook sees it.
      await createShop(1)
      if (queued) {
        await payload.jobs.run()
      }

      const run = (await findRuns()).at(-1)!
      expect(run.status).toBe('completed')
      expect(run.triggerData?.doc.order).toMatchObject({ number: 'ORD-1' })
      expect(Object.keys(run.triggerData?.doc.order).sort()).toEqual(['createdAt', 'customer', 'id', 'number', 'updatedAt'])
      expect(capturedInputs).toHaveLength(1)
      expect(capturedInputs[0].order.number).toBe('ORD-1')
      expect(JSON.stringify(capturedInputs[0])).not.toContain(ACCESS_TOKEN)
      await expectNoneStored([...ORDER_SECRETS, VAT_NUMBER, SIGNED_URL])
    })
  })

  describe('an allowlist', () => {
    it('hides every unlisted field from conditions and step inputs of an inline run, with the key absent', async () => {
      await init(allowPolicy)
      await createWorkflow('orders', [
        {
          slug: 'capture',
          type: captureTask.slug,
          config: {
            number: '{{trigger.doc.number}}',
            order: '{{trigger.doc}}',
            status: '{{trigger.doc.status}}',
            token: '{{trigger.doc.accessToken}}',
          },
        },
        {
          slug: 'only-with-token',
          type: captureTask.slug,
          condition: '$exists(trigger.doc.accessToken)',
          config: {},
        },
      ])
      // Would only run if the trigger condition could see the status.
      await createWorkflow('orders', [{ slug: 'capture', type: captureTask.slug, config: { marker: 'second' } }], {
        condition: 'trigger.doc.status = "paid"',
      })

      const { order } = await createShop()

      const runs = await findRuns()
      expect(runs).toHaveLength(1)
      const [run] = runs
      expect(run.status).toBe('completed')
      expect(capturedInputs).toHaveLength(1)
      expect(capturedInputs[0].number).toBe('ORD-1')
      expect(capturedInputs[0].status).toBeUndefined()
      expect(capturedInputs[0].token).toBeUndefined()
      // The document keeps what the list names, its id and its timestamps.
      expect(Object.keys(capturedInputs[0].order).sort()).toEqual(['createdAt', 'customer', 'id', 'number', 'updatedAt'])
      expect(Object.keys(run.triggerData?.doc).sort()).toEqual(['createdAt', 'customer', 'id', 'number', 'updatedAt'])
      expect(String(run.triggerData?.doc.id)).toBe(String(order.id))
      expect(run.stepResults?.find((result) => result.slug === 'only-with-token')?.status).toBe('skipped')
      await expectNoneStored([...ORDER_SECRETS, '"status":"paid"'])
    })

    it('leaves collections without a rule as they were', async () => {
      await init({ fieldPolicy: { collections: { orders: { allow: ['number'] } } } })
      await createWorkflow('payments', [{ slug: 'capture', type: captureTask.slug, config: { payment: '{{trigger.doc}}' } }])

      await createShop(1)

      const [run] = await findRuns()
      expect(run.triggerData?.doc.amount).toBe(25)
      expect(run.triggerData?.doc.receipt.signedUrl).toBe(SIGNED_URL)
      expect(run.triggerData?.doc.order).not.toHaveProperty('accessToken')
    })
  })

  describe('a denylist without hideFromExpressions', () => {
    it('still lets an inline step name a denied field of the trigger document, but not copy it with the document', async () => {
      await init({ fieldPolicy: { collections: { orders: { deny: ['accessToken', 'internalNote'] } } } })
      await createWorkflow('orders', [
        {
          slug: 'capture',
          type: captureTask.slug,
          config: { order: '{{trigger.doc}}', token: '{{trigger.doc.accessToken}}' },
        },
      ])

      await createShop()

      expect(capturedInputs).toHaveLength(1)
      expect(capturedInputs[0].token).toBe(ACCESS_TOKEN)
      expect(capturedInputs[0].order).not.toHaveProperty('accessToken')
      const [run] = await findRuns()
      expect(run.triggerData?.doc).not.toHaveProperty('accessToken')
      expect(run.logs?.some((log) => log.level === 'warn')).toBe(false)
    })
  })

  describe('configuration', () => {
    const build = (pluginOptions: Partial<WorkflowsPluginConfig>) =>
      (async () => buildTestConfig({ dbFile: 'unused.db', pluginOptions, prePlugins: [withShop] }))()

    it('refuses a rule with both an allowlist and a denylist', async () => {
      await expect(
        build({ fieldPolicy: { collections: { orders: { allow: ['number'], deny: ['accessToken'] } as never } } }),
      ).rejects.toThrow('fieldPolicy.collections.orders has both "allow" and "deny"')
    })

    it('refuses an allowlist for a collection that redactFields lists', async () => {
      await expect(
        build({
          fieldPolicy: { collections: { orders: { allow: ['number'] } } },
          redactFields: { collections: { orders: ['accessToken'] } },
        }),
      ).rejects.toThrow('"orders" has an allowlist in fieldPolicy.collections.orders and a denylist in redactFields.collections.orders')
    })

    it('accepts redactFields and fieldPolicy for different collections, and applies both', async () => {
      await init({
        fieldPolicy: { collections: { orders: { allow: ['number'] } } },
        redactFields: { collections: { customers: ['vatNumber'] } },
      })
      const { customer, order } = await createShop()

      expect(
        applyFieldPolicy(payload, { collection: 'orders' }, { id: order.id, number: 'ORD-1', accessToken: ACCESS_TOKEN, customer }),
      ).toEqual({ id: order.id, number: 'ORD-1' })
      expect(applyFieldPolicy(payload, { collection: 'customers' }, { id: 1, name: 'Ada', vatNumber: VAT_NUMBER })).toEqual({
        id: 1,
        name: 'Ada',
      })
    })
  })

  describe('custom steps', () => {
    it('are not covered, unless the step applies the policy itself', async () => {
      await init(allowPolicy)
      await createShop()
      await createWorkflow('posts', [{ slug: 'custom', type: customOrdersTask.slug, config: {} }])

      await firePostsTrigger(false)

      const run = (await findRuns()).at(-1)!
      const output = run.stepResults?.[0].output
      expect(output?.raw[0].accessToken).toBe(ACCESS_TOKEN)
      expect(output?.cleaned[0]).toMatchObject({ number: 'ORD-1' })
      expect(output?.cleaned[0]).not.toHaveProperty('accessToken')
    })
  })

  describe('the warning for an expression that reads a removed field', () => {
    const warningsOf = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls
        .map((call) => call.find((argument) => typeof argument === 'string'))
        .filter((message): message is string => typeof message === 'string' && message.includes('field policy removes'))

    it('is given once per workflow and path, in the server log and in the logs of the run that noticed it', async () => {
      await init(allowPolicy)
      const { payment } = await createShop()
      await createWorkflow('posts', probeSteps(payment.id))
      const warn = vi.spyOn(getPluginLogger(payload), 'warn')

      await firePostsTrigger(false)
      await firePostsTrigger(false)

      const warnings = warningsOf(warn)
      // Two paths read the token: through `doc` and through `docs[0]`. The
      // copy step reads the first of them again, which is not repeated.
      expect(warnings).toHaveLength(2)
      expect(warnings[0]).toContain('step "capture"')
      expect(warnings[0]).toContain('steps.read-payment.output.doc.order.accessToken')
      expect(warnings[0]).toContain('"accessToken" is not on the allowlist of collection "orders"')
      expect(warnings[1]).toContain('steps.read-payment.output.docs.order.accessToken')

      const [first, second] = (await findRuns()).slice(-2)
      expect(first.logs?.filter((log) => log.level === 'warn')).toHaveLength(2)
      expect(second.logs?.filter((log) => log.level === 'warn')).toHaveLength(0)
    })

    it('covers trigger and step conditions and the trigger document', async () => {
      await init(allowPolicy)
      const warn = vi.spyOn(getPluginLogger(payload), 'warn')
      await createWorkflow(
        'orders',
        [{ slug: 'capture', type: captureTask.slug, condition: '$exists(trigger.doc.internalNote)', config: { ok: '{{trigger.doc.number}}' } }],
        { condition: 'trigger.operation = "create" and $not(trigger.doc.status = "draft")' },
      )

      await createShop()

      const warnings = warningsOf(warn)
      expect(warnings).toHaveLength(2)
      expect(warnings.some((message) => message.includes('trigger condition') && message.includes('trigger.doc.status'))).toBe(true)
      expect(warnings.some((message) => message.includes('step "capture"') && message.includes('trigger.doc.internalNote'))).toBe(true)
    })

    it('is not given for a denied field that an inline run can still read, and is given once the run is queued', async () => {
      const policy: Partial<WorkflowsPluginConfig> = { redactFields: { collections: { orders: ['accessToken'] } } }
      const steps: StepDefinition[] = [{ slug: 'capture', type: captureTask.slug, config: { token: '{{trigger.doc.accessToken}}' } }]

      await init(policy)
      const warn = vi.spyOn(getPluginLogger(payload), 'warn')
      await createWorkflow('orders', steps)
      await createShop()
      expect(capturedInputs[0].token).toBe(ACCESS_TOKEN)
      expect(warningsOf(warn)).toHaveLength(0)
      await payload.destroy()
      removeDbFile(dbFile)

      await init({ ...policy, execution: { mode: 'queue' } })
      await createWorkflow('orders', steps)
      await createShop()
      await payload.jobs.run()
      expect(capturedInputs[0].token).toBeUndefined()
      // The queued run's job logs through the plugin's own child logger, so
      // the warning is looked up where a workflow author sees it: on the run.
      const [run] = await findRuns()
      const logged = (run.logs ?? []).filter((log) => log.level === 'warn')
      expect(logged).toHaveLength(1)
      expect(logged[0].message).toContain('trigger.doc.accessToken')
      expect(logged[0].message).toContain('"accessToken" of collection "orders" is denied or hidden')
    })
  })

  describe('retrying a stored run', () => {
    it('applies the policy in force today to the stored trigger data and to reused step outputs', async () => {
      // The original run is stored without any policy and fails at its last step.
      await init({})
      const { order } = await createShop()
      await createWorkflow('payments', [
        {
          slug: 'read-payment',
          type: ReadDocumentStepTask.slug,
          config: { id: '{{trigger.doc.id}}', collectionSlug: 'payments', depth: 1 },
        },
        { slug: 'fail', type: failingTask.slug, config: {}, dependsOn: ['read-payment'] },
        {
          slug: 'capture',
          type: captureTask.slug,
          config: {
            fromStep: '{{steps.`read-payment`.output.doc.order}}',
            fromTrigger: '{{trigger.doc.order}}',
            token: '{{trigger.doc.order.accessToken}}',
          },
          dependsOn: ['fail'],
        },
      ])
      failingShouldFail = true
      await payload.create({ collection: 'payments', data: { amount: 5, order: order.id } })
      const [original] = await findRuns()
      expect(original.status).toBe('failed')
      expect(JSON.stringify(original)).toContain(ACCESS_TOKEN)
      const reused = dbFile
      await payload.destroy()

      // The same database, now with a policy.
      await init(allowPolicy, reused)
      const retried = await retryWorkflowRun(payload, original.id, { resumeFromFailedStep: true }) as unknown as StoredRun

      expect(retried.status).toBe('completed')
      expect(retried.triggerData?.doc.order.number).toBe('ORD-1')
      expect(JSON.stringify(retried)).not.toContain(ACCESS_TOKEN)
      expect(JSON.stringify(retried)).not.toContain(INTERNAL_NOTE)
      expect(capturedInputs).toHaveLength(1)
      expect(capturedInputs[0].fromStep.number).toBe('ORD-1')
      expect(capturedInputs[0].fromTrigger.number).toBe('ORD-1')
      expect(JSON.stringify(capturedInputs[0])).not.toContain(ACCESS_TOKEN)
      // Only the original run, stored before the policy, still holds the token.
      const runs = await findRuns()
      expect(runs.filter((run) => JSON.stringify(run).includes(ACCESS_TOKEN)).map((run) => String(run.id))).toEqual([
        String(original.id),
      ])
    })
  })
})
