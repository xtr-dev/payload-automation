import fs from 'fs'
import os from 'os'
import path from 'path'
import { getPayload, type Config, type Payload, type TaskConfig } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { triggerWorkflowById } from '../../src/core/trigger-custom-workflow.js'
import { CreateDocumentStepTask } from '../../src/steps/create-document.js'
import { DeleteDocumentStepTask } from '../../src/steps/delete-document.js'
import { ReadDocumentStepTask } from '../../src/steps/read-document.js'
import { UpdateDocumentStepTask } from '../../src/steps/update-document.js'
import { buildTestConfig } from './build-test-config.js'

const uniqueId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

// The expression workflows needed before `$id` existed. It has to keep working.
const LONG_FORM = '($type(trigger.doc.session) = "object" ? trigger.doc.session.id : trigger.doc.session)'

// Inputs the capture step received at run time, in call order.
const capturedInputs: Array<Record<string, any>> = []
const captureTask: TaskConfig<string> = {
  slug: 'capture-step',
  label: 'Capture',
  handler: ({ input }) => {
    capturedInputs.push(input as Record<string, any>)
    return Promise.resolve({ output: {}, state: 'succeeded' })
  },
}

/**
 * Bookings refer to a session in the three ways a Payload relationship can:
 * to one collection, to one of several collections, and to many documents.
 * Logs have the same fields, for a create step to fill from a booking.
 */
const relationshipFields = [
  { name: 'session', type: 'relationship', relationTo: 'sessions' },
  { name: 'about', type: 'relationship', relationTo: ['sessions', 'speakers'] },
  { name: 'extras', type: 'relationship', hasMany: true, relationTo: 'sessions' },
] as const

const withCollections = (config: Config): Config => ({
  ...config,
  collections: [
    ...(config.collections ?? []),
    { slug: 'sessions', fields: [{ name: 'title', type: 'text' }] },
    { slug: 'speakers', fields: [{ name: 'name', type: 'text' }] },
    { slug: 'bookings', fields: [...relationshipFields] },
    { slug: 'logs', fields: [...relationshipFields] },
  ],
})

type StoredRun = {
  status: string
  stepResults?: Array<{ error?: string; input?: Record<string, any>; output?: Record<string, any>; slug?: string; status?: string }>
}

type StepDefinition = { config: Record<string, unknown>; dependsOn?: string[]; slug: string; type: string }

describe('relationship values as IDs', () => {
  const dbFile = path.join(os.tmpdir(), `payload-automation-relationship-id-${uniqueId()}.db`)
  let payload: Payload
  // The workflows the current test created: the ones whose runs it looks at.
  const workflowIds: Array<number | string> = []

  beforeAll(async () => {
    payload = await getPayload({
      config: buildTestConfig({
        dbFile,
        pluginOptions: {
          collectionTriggers: { bookings: true },
          steps: [
            captureTask,
            CreateDocumentStepTask,
            DeleteDocumentStepTask,
            ReadDocumentStepTask,
            UpdateDocumentStepTask,
          ] as unknown as TaskConfig<string>[],
        },
        prePlugins: [withCollections],
      }),
      key: uniqueId(),
    })
  })

  afterAll(async () => {
    await payload.destroy()
    for (const suffix of ['', '-shm', '-wal']) {
      fs.rmSync(`${dbFile}${suffix}`, { force: true })
    }
  })

  beforeEach(async () => {
    capturedInputs.length = 0
    // One workflow per test: an enabled workflow of an earlier test would
    // run again on the next booking.
    for (const id of workflowIds.splice(0)) {
      await payload.update({ collection: 'workflows', id, data: { enabled: false } })
    }
  })

  const createWorkflow = async (trigger: Record<string, unknown>, steps: StepDefinition[]) => {
    const triggerDoc = await payload.create({ collection: 'automation-triggers', data: trigger as any })
    const stepIds: Array<number | string> = []
    for (const step of steps) {
      const created = await payload.create({
        collection: 'automation-steps',
        data: { name: step.slug, type: step.type, config: step.config },
      })
      stepIds.push(created.id)
    }
    const workflow = await payload.create({
      collection: 'workflows',
      data: {
        _status: 'published',
        name: 'relationship ids',
        slug: `relationship-ids-${uniqueId()}`,
        // Every step runs, so one test sees what each of them did.
        errorHandling: 'continue',
        triggers: [triggerDoc.id],
        steps: steps.map((step, index) => ({
          dependencies: (step.dependsOn ?? []).map((slug) => ({ slug })),
          slug: step.slug,
          step: stepIds[index],
          stepName: step.slug,
        })),
      },
    })
    workflowIds.push(workflow.id)
    return workflow
  }

  const onBookingCreated = (steps: StepDefinition[]) =>
    createWorkflow(
      {
        name: 'booking created',
        type: 'collection-hook',
        collectionSlug: 'bookings',
        condition: 'trigger.operation = "create"',
        hook: 'afterChange',
      },
      steps,
    )

  const onlyRun = async (): Promise<StoredRun> => {
    const { docs } = await payload.find({
      collection: 'workflow-runs',
      depth: 0,
      pagination: false,
      where: { workflow: { in: workflowIds } },
    })
    expect(docs).toHaveLength(1)
    return docs[0] as unknown as StoredRun
  }

  const stepResult = (run: StoredRun, slug: string) => {
    const result = run.stepResults?.find((step) => step.slug === slug)
    expect(result, `step ${slug}`).toBeDefined()
    return result!
  }

  const createSessions = async () => {
    const session = await payload.create({ collection: 'sessions', data: { title: 'Keynote' } })
    const extraA = await payload.create({ collection: 'sessions', data: { title: 'Workshop A' } })
    const extraB = await payload.create({ collection: 'sessions', data: { title: 'Workshop B' } })
    const doomed = await payload.create({ collection: 'sessions', data: { title: 'Cancelled' } })
    const speaker = await payload.create({ collection: 'speakers', data: { name: 'Ada' } })
    return { doomed, extraA, extraB, session, speaker }
  }

  // The same workflow has to do the same work whether the operation that
  // created the booking asked for depth 0 (the trigger's document has IDs)
  // or left the default depth (it has the populated documents).
  describe.each([
    { delivered: 'IDs', depth: 0 as number | undefined },
    { delivered: 'populated documents', depth: undefined },
  ])('when the trigger delivers $delivered', ({ depth }) => {
    it('gives every step the same IDs', async () => {
      const { doomed, extraA, extraB, session, speaker } = await createSessions()
      const idType = typeof session.id

      await onBookingCreated([
        {
          slug: 'capture',
          type: captureTask.slug,
          config: {
            aboutCollection: '{{trigger.doc.about.relationTo}}',
            aboutId: '{{$id(trigger.doc.about)}}',
            aboutShape: '{{$type(trigger.doc.about.value)}}',
            extraIds: '{{$id(trigger.doc.extras)}}',
            extraShape: '{{$type(trigger.doc.extras[0])}}',
            longForm: `{{${LONG_FORM}}}`,
            sessionId: '{{$id(trigger.doc.session)}}',
            sessionShape: '{{$type(trigger.doc.session)}}',
          },
        },
        // The document steps take the relationship value as it is.
        { slug: 'read-session', type: 'read-document', config: { id: '{{trigger.doc.session}}', collectionSlug: 'sessions' } },
        {
          slug: 'read-about',
          type: 'read-document',
          config: { id: '{{trigger.doc.about}}', collectionSlug: '{{trigger.doc.about.relationTo}}' },
        },
        {
          slug: 'update-extra',
          type: 'update-document',
          config: { id: '{{trigger.doc.extras[0]}}', collectionSlug: 'sessions', data: { title: 'Workshop A (booked)' } },
        },
        {
          slug: 'delete-last-extra',
          type: 'delete-document',
          config: { id: '{{trigger.doc.extras[2]}}', collectionSlug: 'sessions' },
        },
        // Payload itself accepts a populated document where a relationship
        // field expects an ID, so `data` needs no `$id`.
        {
          slug: 'create-log',
          type: 'create-document',
          config: {
            collectionSlug: 'logs',
            data: {
              about: '{{trigger.doc.about}}',
              extras: '{{[trigger.doc.extras[[0..1]]]}}',
              session: '{{trigger.doc.session}}',
            },
          },
        },
      ])

      await payload.create({
        collection: 'bookings',
        data: {
          about: { relationTo: 'speakers', value: speaker.id },
          extras: [extraA.id, extraB.id, doomed.id],
          session: session.id,
        },
        ...(depth === undefined ? {} : { depth }),
      })

      const run = await onlyRun()
      expect(run.stepResults?.map((step) => [step.slug, step.status, step.error])).toEqual([
        ['capture', 'succeeded', undefined],
        ['read-session', 'succeeded', undefined],
        ['read-about', 'succeeded', undefined],
        ['update-extra', 'succeeded', undefined],
        ['delete-last-extra', 'succeeded', undefined],
        ['create-log', 'succeeded', undefined],
      ].map(([slug, status]) => [slug, status, expect.toSatisfy((error) => error === undefined || error === null)]))

      // What the trigger delivered: an ID at depth 0, the document otherwise.
      const captured = capturedInputs[0]
      const expectedShape = depth === 0 ? idType : 'object'
      expect(captured.sessionShape).toBe(expectedShape)
      expect(captured.aboutShape).toBe(expectedShape)
      expect(captured.extraShape).toBe(expectedShape)

      // `$id` gives the same IDs either way, with the type the database uses.
      expect(captured.sessionId).toBe(session.id)
      expect(captured.longForm).toBe(session.id)
      expect(captured.aboutId).toBe(speaker.id)
      expect(captured.aboutCollection).toBe('speakers')
      expect(captured.extraIds).toEqual([extraA.id, extraB.id, doomed.id])

      // The steps acted on the documents the relationships point at, and
      // their stored input shows the ID, not the document.
      expect(stepResult(run, 'read-session').input?.id).toBe(session.id)
      expect(stepResult(run, 'read-session').output?.doc?.title).toBe('Keynote')
      expect(stepResult(run, 'read-about').input?.id).toBe(speaker.id)
      expect(stepResult(run, 'read-about').output?.doc?.name).toBe('Ada')

      const updated = await payload.findByID({ collection: 'sessions', id: extraA.id })
      expect(updated.title).toBe('Workshop A (booked)')

      const { docs: sessions } = await payload.find({ collection: 'sessions', depth: 0, pagination: false })
      const remaining = sessions.map((doc) => doc.id)
      expect(remaining).not.toContain(doomed.id)
      expect(remaining).toEqual(expect.arrayContaining([session.id, extraA.id, extraB.id]))

      const { docs: logs } = await payload.find({ collection: 'logs', depth: 0, pagination: false, sort: '-createdAt' })
      expect(logs[0].session).toBe(session.id)
      expect(logs[0].about).toEqual({ relationTo: 'speakers', value: speaker.id })
      expect(logs[0].extras).toEqual([extraA.id, extraB.id])
    })
  })

  describe('an id that names no document', () => {
    const documentSteps = (id: string): StepDefinition[] => [
      { slug: 'read', type: 'read-document', config: { id, collectionSlug: 'sessions' } },
      // With `where` as well, which is what the step would fall back to.
      { slug: 'read-where', type: 'read-document', config: { id, collectionSlug: 'sessions', where: {} } },
      { slug: 'update', type: 'update-document', config: { id, collectionSlug: 'sessions', data: { title: 'changed' } } },
      { slug: 'delete', type: 'delete-document', config: { id, collectionSlug: 'sessions', where: {} } },
      { slug: 'capture', type: captureTask.slug, config: { read: '{{steps.read.output.doc.id}}' } },
    ]

    const sessionTitles = async () => {
      const { docs } = await payload.find({ collection: 'sessions', depth: 0, pagination: false, sort: 'title' })
      return docs.map((doc) => doc.title)
    }

    it('fails every document step when the relationship is empty, and touches nothing', async () => {
      await createSessions()
      const before = await sessionTitles()
      await onBookingCreated(documentSteps('{{trigger.doc.session}}'))

      // A booking without a session: `trigger.doc.session` is empty.
      await payload.create({ collection: 'bookings', data: {}, depth: 0 })

      const run = await onlyRun()
      for (const slug of ['read', 'read-where', 'update', 'delete']) {
        const result = stepResult(run, slug)
        expect(result.status, slug).toBe('failed')
        expect(result.error, slug).toBe(
          'Input "id" is empty: its expression evaluated to no value, so there is no document to act on',
        )
        expect(result.output ?? null, slug).toBeNull()
      }
      expect(await sessionTitles()).toEqual(before)
      // The later step did not get some other session from the failed read.
      expect(capturedInputs[0]?.read).toBeUndefined()
    })

    it('fails every document step for an object that is not a document', async () => {
      await createSessions()
      const before = await sessionTitles()
      const workflow = await createWorkflow({ name: 'manual', type: 'manual' }, documentSteps('{{trigger.data.session}}'))

      const result = await triggerWorkflowById(payload, String(workflow.id), 'manual', { session: { title: 'Keynote' } })
      expect(result.status).toBe('triggered')

      const run = await onlyRun()
      for (const slug of ['read', 'read-where', 'update', 'delete']) {
        const step = stepResult(run, slug)
        expect(step.status, slug).toBe('failed')
        expect(step.error, slug).toBe(
          'Input "id" is not a document ID: got an object without an "id". Pass an ID, a document or a relationship value',
        )
      }
      expect(await sessionTitles()).toEqual(before)
    })

    it('still reads and deletes by where when the step has no id', async () => {
      const { doomed } = await createSessions()
      const workflow = await createWorkflow({ name: 'manual', type: 'manual' }, [
        { slug: 'read', type: 'read-document', config: { collectionSlug: 'sessions', where: { title: { equals: 'Keynote' } } } },
        // An empty `id`, as a form leaves it, is no id either.
        { slug: 'delete', type: 'delete-document', config: { id: '', collectionSlug: 'sessions', where: { id: { equals: doomed.id } } } },
      ])

      await triggerWorkflowById(payload, String(workflow.id), 'manual')

      const run = await onlyRun()
      expect(stepResult(run, 'read').output?.doc?.title).toBe('Keynote')
      expect(stepResult(run, 'delete').output?.deletedCount).toBe(1)
    })
  })
})
