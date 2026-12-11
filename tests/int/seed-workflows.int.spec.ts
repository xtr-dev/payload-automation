import fs from 'fs'
import os from 'os'
import path from 'path'
import { getPayload } from 'payload'
import type { Payload, TaskConfig } from 'payload'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildTestConfig, noopTask } from './build-test-config.js'
import type { SeedWorkflow } from '../../src/plugin/config-types.js'
import { seedWorkflows } from '../../src/plugin/seed-workflows.js'
import { hashWebhookSecret } from '../../src/utils/webhook.js'

const singleTriggerWorkflow: SeedWorkflow = {
  slug: 'test-seeded-workflow',
  name: 'Test Seeded Workflow',
  description: 'A workflow seeded once at boot',
  triggers: [
    {
      type: 'collection-hook',
      parameters: { collectionSlug: 'posts', hook: 'afterChange' },
    },
  ],
  steps: [
    {
      name: 'Step One',
      type: 'noop-step',
      input: { message: 'v1' },
    },
  ],
}

const allTriggerTypesWorkflow: SeedWorkflow = {
  slug: 'test-all-trigger-types',
  name: 'Test All Trigger Types',
  triggers: [
    { type: 'collection-hook', parameters: { collectionSlug: 'posts', hook: 'afterChange' } },
    { type: 'global-hook', parameters: { globalSlug: 'settings', hook: 'afterChange' } },
    { type: 'scheduled', parameters: { schedule: '0 9 * * *', timezone: 'Europe/Amsterdam' } },
    { type: 'webhook', parameters: { webhookPath: 'my-webhook', webhookSecret: 'seed-test-secret' } },
  ],
  steps: [
    {
      name: 'Step One',
      type: 'noop-step',
      input: {},
    },
  ],
}

const uniqueId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

const newDbFile = () => path.join(os.tmpdir(), `payload-automation-test-${uniqueId()}.db`)

// getPayload() caches instances process-wide by `key` (default 'default') and
// destroy() does not clear that cache, so reusing the default key across
// calls silently hands back a previous, already-destroyed instance instead
// of initializing against the new config. Each call needs its own key -
// including the second call that simulates a server restart against the
// same database file.
const getTestPayload = (config: ReturnType<typeof buildTestConfig>) =>
  getPayload({ config, key: uniqueId() })

const removeDbFile = (dbFile: string) => {
  for (const suffix of ['', '-shm', '-wal']) {
    const file = `${dbFile}${suffix}`
    if (fs.existsSync(file)) {
      fs.rmSync(file)
    }
  }
}

describe('seedWorkflows', () => {
  let dbFile: string
  let payload: Payload | undefined

  beforeEach(() => {
    dbFile = newDbFile()
  })

  afterEach(async () => {
    if (payload) {
      await payload.destroy()
      payload = undefined
    }
    removeDbFile(dbFile)
  })

  it('creates the workflow, trigger and step records on first boot', async () => {
    payload = await getTestPayload(
      buildTestConfig({ dbFile, seedWorkflows: [singleTriggerWorkflow] })
    )

    const workflows = await payload.find({
      collection: 'workflows',
      where: { slug: { equals: singleTriggerWorkflow.slug } },
      depth: 0,
      overrideAccess: true,
    })
    expect(workflows.docs).toHaveLength(1)

    const triggers = await payload.find({ collection: 'automation-triggers', overrideAccess: true })
    expect(triggers.docs).toHaveLength(1)

    const steps = await payload.find({ collection: 'automation-steps', overrideAccess: true })
    expect(steps.docs).toHaveLength(1)

    const workflow = workflows.docs[0] as Record<string, any>
    expect(workflow.readOnly).toBe(true)
    expect(workflow.triggers).toEqual([triggers.docs[0].id])
    expect(workflow.steps).toHaveLength(1)
    expect(workflow.steps[0].step).toBe(steps.docs[0].id)
  })

  it('does not create duplicate records when onInit runs again against the same database', async () => {
    payload = await getTestPayload(
      buildTestConfig({ dbFile, seedWorkflows: [singleTriggerWorkflow] })
    )

    await payload.destroy()
    payload = undefined

    // Simulate a server restart: same database file, same seed config, a
    // fresh Payload instance running onInit again.
    payload = await getTestPayload(
      buildTestConfig({ dbFile, seedWorkflows: [singleTriggerWorkflow] })
    )

    const workflows = await payload.find({
      collection: 'workflows',
      where: { slug: { equals: singleTriggerWorkflow.slug } },
      overrideAccess: true,
    })
    expect(workflows.docs).toHaveLength(1)

    const triggers = await payload.find({ collection: 'automation-triggers', overrideAccess: true })
    expect(triggers.docs).toHaveLength(1)

    const steps = await payload.find({ collection: 'automation-steps', overrideAccess: true })
    expect(steps.docs).toHaveLength(1)
  })

  it('maps trigger parameters to the correct fields for each trigger type', async () => {
    payload = await getTestPayload(
      buildTestConfig({ dbFile, seedWorkflows: [allTriggerTypesWorkflow] })
    )

    const triggers = await payload.find({
      collection: 'automation-triggers',
      sort: 'createdAt',
      overrideAccess: true,
    })
    expect(triggers.docs).toHaveLength(4)
    const [collectionHook, globalHook, scheduled, webhook] = triggers.docs as Record<string, any>[]

    expect(collectionHook.type).toBe('collection-hook')
    expect(collectionHook.collectionSlug).toBe('posts')
    expect(collectionHook.hook).toBe('afterChange')

    expect(globalHook.type).toBe('global-hook')
    expect(globalHook.globalSlug).toBe('settings')
    expect(globalHook.hook).toBe('afterChange')

    expect(scheduled.type).toBe('scheduled')
    expect(scheduled.schedule).toBe('0 9 * * *')
    expect(scheduled.timezone).toBe('Europe/Amsterdam')

    expect(webhook.type).toBe('webhook')
    expect(webhook.webhookPath).toBe('my-webhook')
    // The secret from parameters.webhookSecret is write-only: only its hash is stored.
    expect(webhook.webhookSecret ?? undefined).toBeUndefined()
  })

  it('does not seed a workflow whose scheduled trigger has an invalid timezone', async () => {
    const invalidTimezoneWorkflow: SeedWorkflow = {
      slug: 'test-invalid-timezone',
      name: 'Test Invalid Timezone',
      triggers: [
        { type: 'collection-hook', parameters: { collectionSlug: 'posts', hook: 'afterChange' } },
        { type: 'scheduled', parameters: { schedule: '0 9 * * *', timezone: 'Mars/Olympus_Mons' } },
      ],
      steps: [{ name: 'Step One', type: 'noop-step', input: {} }],
    }
    payload = await getTestPayload(
      buildTestConfig({ dbFile, seedWorkflows: [invalidTimezoneWorkflow] })
    )

    const workflows = await payload.find({ collection: 'workflows', overrideAccess: true })
    expect(workflows.docs).toHaveLength(0)
    // The valid collection-hook trigger before it is not left behind either.
    const triggers = await payload.find({ collection: 'automation-triggers', overrideAccess: true })
    expect(triggers.docs).toHaveLength(0)
  })

  // Boots Payload on the test's database file with the given seed definitions,
  // after shutting down the previous instance: a server restart with new code.
  const boot = async (seedWorkflows: SeedWorkflow[]): Promise<Payload> => {
    if (payload) {
      await payload.destroy()
    }
    payload = await getTestPayload(buildTestConfig({ dbFile, seedWorkflows }))
    return payload
  }

  const findWorkflow = async (slug: string): Promise<Record<string, any>> => {
    const workflows = await payload!.find({
      collection: 'workflows',
      where: { slug: { equals: slug } },
      depth: 0,
      overrideAccess: true,
    })
    expect(workflows.docs).toHaveLength(1)
    return workflows.docs[0] as Record<string, any>
  }

  const allIds = async (collection: 'automation-steps' | 'automation-triggers') =>
    (await payload!.find({ collection, limit: 100, overrideAccess: true })).docs.map((doc) => doc.id)

  const twoStepWorkflow: SeedWorkflow = {
    slug: 'test-two-steps',
    name: 'Two Steps',
    description: 'First version',
    triggers: [
      { type: 'collection-hook', parameters: { collectionSlug: 'posts', hook: 'afterChange' } },
    ],
    steps: [
      { name: 'First', slug: 'first', type: 'noop-step', input: { message: 'v1', nested: { a: 1, b: [1, 2] } } },
      { name: 'Second', slug: 'second', type: 'noop-step', input: {}, dependencies: ['first'] },
    ],
  }

  it('leaves a workflow untouched when its definition has not changed', async () => {
    await boot([twoStepWorkflow, allTriggerTypesWorkflow])
    const before = [await findWorkflow(twoStepWorkflow.slug), await findWorkflow(allTriggerTypesWorkflow.slug)]
    const triggerIdsBefore = await allIds('automation-triggers')
    const stepIdsBefore = await allIds('automation-steps')

    await boot([twoStepWorkflow, allTriggerTypesWorkflow])
    const after = [await findWorkflow(twoStepWorkflow.slug), await findWorkflow(allTriggerTypesWorkflow.slug)]

    // updatedAt only moves when the workflow is written, so equal documents
    // prove the second boot made no update.
    expect(after).toEqual(before)
    expect(await allIds('automation-triggers')).toEqual(triggerIdsBefore)
    expect(await allIds('automation-steps')).toEqual(stepIdsBefore)
  })

  it('updates the stored workflow in place when its definition changes', async () => {
    await boot([twoStepWorkflow])
    const before = await findWorkflow(twoStepWorkflow.slug)

    await boot([
      {
        ...twoStepWorkflow,
        name: 'Two Steps (renamed)',
        description: 'Second version',
        steps: [
          { ...twoStepWorkflow.steps[0], input: { message: 'v2' } },
          twoStepWorkflow.steps[1],
          { name: 'Third', slug: 'third', type: 'noop-step', input: {}, dependencies: ['second'] },
        ],
      },
    ])
    const after = await findWorkflow(twoStepWorkflow.slug)

    expect(after.id).toBe(before.id)
    expect(after.name).toBe('Two Steps (renamed)')
    expect(after.description).toBe('Second version')
    expect(after.readOnly).toBe(true)
    // The trigger did not change, so the same document is still referenced.
    expect(after.triggers).toEqual(before.triggers)

    expect(after.steps.map((step: any) => step.slug)).toEqual(['first', 'second', 'third'])
    expect(after.steps[0].inputOverrides).toEqual({ message: 'v2' })
    // A changed step gets a new step document, an unchanged one keeps its own.
    expect(after.steps[0].step).not.toBe(before.steps[0].step)
    expect(after.steps[1].step).toBe(before.steps[1].step)
    expect(after.steps[2].dependencies.map((dep: any) => dep.slug)).toEqual(['second'])

    // The replaced step document is removed, so no orphans are left.
    const stepIds = await allIds('automation-steps')
    expect(stepIds).toHaveLength(3)
    expect(stepIds).not.toContain(before.steps[0].step)
    const firstStep = await payload!.findByID({ collection: 'automation-steps', id: after.steps[0].step })
    expect(firstStep.config).toEqual({ message: 'v2' })
  })

  it('updates a changed trigger in place and removes triggers and steps dropped from the definition', async () => {
    await boot([
      {
        ...twoStepWorkflow,
        triggers: [
          ...twoStepWorkflow.triggers,
          { type: 'scheduled', parameters: { schedule: '0 9 * * *' } },
        ],
      },
    ])
    const before = await findWorkflow(twoStepWorkflow.slug)
    expect(before.triggers).toHaveLength(2)

    await boot([
      {
        ...twoStepWorkflow,
        triggers: [
          { type: 'collection-hook', parameters: { collectionSlug: 'posts', hook: 'afterDelete' } },
        ],
        steps: [twoStepWorkflow.steps[0]],
      },
    ])
    const after = await findWorkflow(twoStepWorkflow.slug)

    // The collection hook trigger keeps its document; the scheduled trigger
    // the definition dropped is deleted.
    expect(after.triggers).toEqual([before.triggers[0]])
    expect(await allIds('automation-triggers')).toEqual(after.triggers)
    const trigger = await payload!.findByID({ collection: 'automation-triggers', id: after.triggers[0] })
    expect(trigger.hook).toBe('afterDelete')

    expect(after.steps).toHaveLength(1)
    expect(after.steps[0].step).toBe(before.steps[0].step)
    expect(await allIds('automation-steps')).toEqual([before.steps[0].step])
  })

  it('applies a reorder of steps without recreating the step documents', async () => {
    const independentSteps: SeedWorkflow = {
      ...twoStepWorkflow,
      steps: [
        { name: 'First', slug: 'first', type: 'noop-step', input: {} },
        { name: 'Second', slug: 'second', type: 'noop-step', input: {} },
      ],
    }
    await boot([independentSteps])
    const before = await findWorkflow(independentSteps.slug)

    await boot([{ ...independentSteps, steps: [independentSteps.steps[1], independentSteps.steps[0]] }])
    const after = await findWorkflow(independentSteps.slug)

    expect(after.steps.map((step: any) => step.slug)).toEqual(['second', 'first'])
    expect(after.steps.map((step: any) => step.step)).toEqual([before.steps[1].step, before.steps[0].step])
    expect(await allIds('automation-steps')).toHaveLength(2)
  })

  it('keeps the trigger documents when the triggers are reordered or one is inserted in front', async () => {
    const hook = { type: 'collection-hook', parameters: { collectionSlug: 'posts', hook: 'afterChange' } } as const
    const schedule = { type: 'scheduled', parameters: { schedule: '0 9 * * *' } } as const
    const manual = { type: 'manual' } as const
    await boot([{ ...twoStepWorkflow, triggers: [hook, schedule] }])
    const before = await findWorkflow(twoStepWorkflow.slug)

    await boot([{ ...twoStepWorkflow, triggers: [schedule, hook] }])
    const reordered = await findWorkflow(twoStepWorkflow.slug)

    // Runs that these triggers fired keep a valid firedTrigger.
    expect(reordered.triggers).toEqual([before.triggers[1], before.triggers[0]])
    expect(await allIds('automation-triggers')).toHaveLength(2)

    await boot([{ ...twoStepWorkflow, triggers: [manual, schedule, hook] }])
    const inserted = await findWorkflow(twoStepWorkflow.slug)

    expect(inserted.triggers.slice(1)).toEqual(reordered.triggers)
    expect(await allIds('automation-triggers')).toHaveLength(3)
  })

  it('gives two identical triggers their own documents and keeps both across a restart', async () => {
    const hook = { type: 'collection-hook', parameters: { collectionSlug: 'posts', hook: 'afterChange' } } as const
    const schedule = { type: 'scheduled', parameters: { schedule: '0 9 * * *' } } as const
    await boot([{ ...twoStepWorkflow, triggers: [hook, hook] }])
    const before = await findWorkflow(twoStepWorkflow.slug)
    expect(new Set(before.triggers).size).toBe(2)

    await boot([{ ...twoStepWorkflow, triggers: [schedule, hook, hook] }])
    const after = await findWorkflow(twoStepWorkflow.slug)

    expect([...after.triggers.slice(1)].sort()).toEqual([...before.triggers].sort())
  })

  // Runs the seeder against the booted instance the way onInit does, with a
  // logger that records error entries, to read what the seeder reports for a
  // definition it rejects.
  const seedCapturingErrors = async (seedWorkflowDefs: SeedWorkflow[]) => {
    const errors: Array<{ details: Record<string, unknown>; message: string }> = []
    const logger = {
      debug: () => undefined,
      error: (details: Record<string, unknown>, message: string) => {
        errors.push({ details, message })
      },
      info: () => undefined,
      warn: () => undefined,
    } as unknown as Payload['logger']
    await seedWorkflows(payload!, seedWorkflowDefs, logger)
    return errors.filter((entry) => entry.message === 'Failed to seed workflow')
  }

  it('rejects a definition in which two steps resolve to the same slug', async () => {
    await boot([])
    const errors = await seedCapturingErrors([
      {
        ...twoStepWorkflow,
        steps: [
          { name: 'Send email', type: 'noop-step', input: { to: 'a' } },
          { name: 'Send Email!', type: 'noop-step', input: { to: 'b' } },
        ],
      },
      singleTriggerWorkflow,
    ])

    expect(errors).toHaveLength(1)
    expect(errors[0].details.workflowSlug).toBe(twoStepWorkflow.slug)
    expect(errors[0].details.error).toContain('Steps "Send email" and "Send Email!" both resolve to the slug "send-email"')
    // Nothing of the rejected workflow is created; the next definition still is.
    const workflows = await payload!.find({ collection: 'workflows', depth: 0, overrideAccess: true })
    expect(workflows.docs.map((doc) => doc.slug)).toEqual([singleTriggerWorkflow.slug])
    expect(await allIds('automation-steps')).toHaveLength(1)
    expect(await allIds('automation-triggers')).toHaveLength(1)
  })

  it('leaves the stored workflow as it was when its definition gets two steps with the same slug', async () => {
    await boot([twoStepWorkflow])
    const before = await findWorkflow(twoStepWorkflow.slug)

    const errors = await seedCapturingErrors([
      {
        ...twoStepWorkflow,
        steps: [...twoStepWorkflow.steps, { name: 'Again', slug: 'first', type: 'noop-step', input: {} }],
      },
    ])

    expect(errors).toHaveLength(1)
    const after = await findWorkflow(twoStepWorkflow.slug)
    expect(after.steps).toEqual(before.steps)
    expect(await allIds('automation-steps')).toHaveLength(2)
  })

  it('rejects a step whose name gives an empty slug', async () => {
    await boot([])
    const errors = await seedCapturingErrors([
      { ...twoStepWorkflow, steps: [{ name: '!!!', type: 'noop-step', input: {} }] },
    ])

    expect(errors).toHaveLength(1)
    expect(errors[0].details.error).toContain('Step "!!!" has no usable slug')
    expect((await payload!.find({ collection: 'workflows', overrideAccess: true })).docs).toHaveLength(0)
  })

  it('logs which field was rejected when a seed fails validation', async () => {
    await boot([])
    const errors = await seedCapturingErrors([
      {
        ...twoStepWorkflow,
        triggers: [{ type: 'scheduled', parameters: { schedule: '0 9 * * *', timezone: 'Mars/Olympus_Mons' } }],
      },
    ])

    expect(errors).toHaveLength(1)
    expect(errors[0].details.error).toContain('timezone')
    expect(errors[0].details.error).toContain('Mars/Olympus_Mons')
  })

  it('rotates the secret of a webhook trigger in place when only the secret changes', async () => {
    const webhookWorkflow = (webhookSecret: string): SeedWorkflow => ({
      ...singleTriggerWorkflow,
      triggers: [{ type: 'webhook', parameters: { webhookPath: '/seed-hook/', webhookSecret } }],
    })
    await boot([webhookWorkflow('first-secret')])
    const before = await findWorkflow(singleTriggerWorkflow.slug)

    // Same secret: the stored hash and the normalized path still match.
    await boot([webhookWorkflow('first-secret')])
    expect((await findWorkflow(singleTriggerWorkflow.slug)).triggers).toEqual(before.triggers)

    await boot([webhookWorkflow('second-secret')])
    const after = await findWorkflow(singleTriggerWorkflow.slug)
    expect(after.triggers).toEqual(before.triggers)
    expect(await allIds('automation-triggers')).toEqual(after.triggers)
    const trigger = await payload!.findByID({
      collection: 'automation-triggers',
      id: after.triggers[0],
      showHiddenFields: true,
    })
    expect(trigger.webhookSecretHash).toBe(hashWebhookSecret('second-secret'))

    // The rotated secret is what the definition now matches: nothing changes
    // on the next start.
    await boot([webhookWorkflow('second-secret')])
    expect((await findWorkflow(singleTriggerWorkflow.slug)).triggers).toEqual(before.triggers)
  })

  it('keeps the trigger document, the runs that reference it and lastFiredAt when a trigger changes', async () => {
    const scheduledWorkflow = (condition?: string): SeedWorkflow => ({
      ...singleTriggerWorkflow,
      triggers: [{ type: 'scheduled', condition, parameters: { schedule: '0 9 * * *' } }],
    })
    await boot([scheduledWorkflow()])
    const before = await findWorkflow(singleTriggerWorkflow.slug)
    const [triggerId] = before.triggers
    // As if the scheduler had fired the trigger and a run recorded it.
    const firedAt = '2024-05-01T09:00:00.000Z'
    await payload!.db.updateOne({ collection: 'automation-triggers', id: triggerId, data: { lastFiredAt: firedAt } })
    const run = await payload!.create({
      collection: 'workflow-runs',
      data: { firedTrigger: triggerId, startedAt: firedAt, status: 'completed', triggeredBy: 'system', workflow: before.id },
    })

    await boot([scheduledWorkflow('trigger.type = "scheduled"')])

    const after = await findWorkflow(singleTriggerWorkflow.slug)
    expect(after.triggers).toEqual([triggerId])
    expect(await allIds('automation-triggers')).toEqual([triggerId])
    const trigger = await payload!.findByID({ collection: 'automation-triggers', id: triggerId })
    expect(trigger.condition).toBe('trigger.type = "scheduled"')
    // The schedule itself did not change, so the trigger does not start
    // counting from now again.
    expect(new Date(trigger.lastFiredAt as string).toISOString()).toBe(firedAt)
    const storedRun = await payload!.findByID({ collection: 'workflow-runs', id: run.id, depth: 0 })
    expect(storedRun.firedTrigger).toBe(triggerId)

    // Removing the condition again clears it on the same document.
    await boot([scheduledWorkflow()])
    const cleared = await payload!.findByID({ collection: 'automation-triggers', id: triggerId })
    expect(cleared.condition ?? null).toBeNull()
    expect((await findWorkflow(singleTriggerWorkflow.slug)).triggers).toEqual([triggerId])
  })

  it('replaces a trigger whose type changes instead of converting the document', async () => {
    await boot([singleTriggerWorkflow])
    const before = await findWorkflow(singleTriggerWorkflow.slug)

    await boot([{ ...singleTriggerWorkflow, triggers: [{ type: 'scheduled', parameters: { schedule: '0 9 * * *' } }] }])

    const after = await findWorkflow(singleTriggerWorkflow.slug)
    expect(after.triggers).toHaveLength(1)
    expect(after.triggers).not.toEqual(before.triggers)
    expect(await allIds('automation-triggers')).toEqual(after.triggers)
  })

  it('overwrites the seeded fields but keeps other settings changed on the stored workflow', async () => {
    await boot([twoStepWorkflow])
    const before = await findWorkflow(twoStepWorkflow.slug)

    // Read-only workflows refuse edits through the admin panel and the API,
    // so these edits can only come from code that bypasses access control.
    await payload!.update({
      collection: 'workflows',
      id: before.id,
      data: { name: 'Renamed by hand', enabled: false, errorHandling: 'continue' },
    })

    // An unchanged definition still differs from the stored name, so the
    // seeded fields are brought back in line with the code.
    await boot([twoStepWorkflow])
    const restored = await findWorkflow(twoStepWorkflow.slug)
    expect(restored.name).toBe(twoStepWorkflow.name)
    // Fields a seed definition does not describe are not reset.
    expect(restored.enabled).toBe(false)
    expect(restored.errorHandling).toBe('continue')
    expect(restored.steps.map((step: any) => step.step)).toEqual(before.steps.map((step: any) => step.step))
  })

  it('keeps a replaced trigger that another workflow still uses', async () => {
    await boot([twoStepWorkflow])
    const before = await findWorkflow(twoStepWorkflow.slug)
    const other = await payload!.create({
      collection: 'workflows',
      data: { _status: 'published', name: 'Made in the admin panel', slug: 'handmade', triggers: before.triggers, steps: [] },
    })

    await boot([
      {
        ...twoStepWorkflow,
        triggers: [
          { type: 'collection-hook', parameters: { collectionSlug: 'posts', hook: 'afterDelete' } },
        ],
      },
    ])
    const after = await findWorkflow(twoStepWorkflow.slug)

    // The shared trigger is not changed under the other workflow: the seeded
    // workflow gets a new document and the old one stays as it was.
    expect(after.triggers).not.toEqual(before.triggers)
    const handmade = await payload!.findByID({ collection: 'workflows', id: other.id, depth: 0 })
    expect(handmade.triggers).toEqual(before.triggers)
    expect(await allIds('automation-triggers')).toHaveLength(2)
    const shared = await payload!.findByID({ collection: 'automation-triggers', id: before.triggers[0] })
    expect(shared.hook).toBe('afterChange')
  })

  it('leaves no triggers or steps behind when creating a new seeded workflow fails', async () => {
    await boot([
      {
        // The second trigger is refused: a webhook trigger needs a secret.
        slug: 'test-failing-trigger',
        name: 'Failing Trigger',
        triggers: [
          { type: 'collection-hook', parameters: { collectionSlug: 'posts', hook: 'afterChange' } },
          { type: 'webhook', parameters: { webhookPath: 'no-secret' } },
        ],
        steps: [{ name: 'Step One', type: 'noop-step', input: {} }],
      },
      {
        // The second step is refused: its type is not a registered task.
        slug: 'test-failing-step',
        name: 'Failing Step',
        triggers: [
          { type: 'collection-hook', parameters: { collectionSlug: 'posts', hook: 'afterChange' } },
        ],
        steps: [
          { name: 'Step One', type: 'noop-step', input: {} },
          { name: 'Step Two', type: 'not-a-registered-step', input: {} },
        ],
      },
      singleTriggerWorkflow,
    ])

    // Only the valid workflow after the two failing ones was seeded.
    const workflows = await payload!.find({ collection: 'workflows', overrideAccess: true })
    expect(workflows.docs.map((doc: any) => doc.slug)).toEqual([singleTriggerWorkflow.slug])
    expect(await allIds('automation-triggers')).toHaveLength(1)
    expect(await allIds('automation-steps')).toHaveLength(1)
  })

  it('keeps the stored workflow and leaves no orphans when updating it fails', async () => {
    await boot([twoStepWorkflow])
    const before = await findWorkflow(twoStepWorkflow.slug)
    const triggerIdsBefore = await allIds('automation-triggers')
    const stepIdsBefore = await allIds('automation-steps')

    await boot([
      {
        ...twoStepWorkflow,
        name: 'Never applied',
        triggers: [
          { type: 'collection-hook', parameters: { collectionSlug: 'posts', hook: 'afterDelete' } },
        ],
        steps: [
          { ...twoStepWorkflow.steps[0], input: { message: 'v2' } },
          { name: 'Broken', slug: 'second', type: 'not-a-registered-step', input: {} },
        ],
      },
    ])

    expect(await findWorkflow(twoStepWorkflow.slug)).toEqual(before)
    expect(await allIds('automation-triggers')).toEqual(triggerIdsBefore)
    expect(await allIds('automation-steps')).toEqual(stepIdsBefore)
    // The trigger had already been updated in place when the step failed; it
    // got its previous hook back, so the stored workflow still fires as before.
    const trigger = await payload!.findByID({ collection: 'automation-triggers', id: triggerIdsBefore[0] })
    expect(trigger.hook).toBe('afterChange')
  })

  const findStepDoc = async (id: number | string): Promise<Record<string, any>> =>
    (await payload!.findByID({ collection: 'automation-steps', id, overrideAccess: true })) as Record<string, any>

  const retryingWorkflow: SeedWorkflow = {
    ...twoStepWorkflow,
    slug: 'test-retry-settings',
    errorHandling: 'retry',
    maxRetries: 5,
    retryDelay: 250,
    timeout: 60000,
    steps: [
      { ...twoStepWorkflow.steps[0], retryOnFailure: true, maxRetries: 2, retryDelay: 10 },
      twoStepWorkflow.steps[1],
    ],
  }

  it('writes the declared retry and timeout settings when it creates a workflow', async () => {
    await boot([retryingWorkflow, twoStepWorkflow])

    const workflow = await findWorkflow(retryingWorkflow.slug)
    expect(workflow).toMatchObject({ errorHandling: 'retry', maxRetries: 5, retryDelay: 250, timeout: 60000 })
    expect(await findStepDoc(workflow.steps[0].step)).toMatchObject({
      retryOnFailure: true,
      maxRetries: 2,
      retryDelay: 10,
    })

    // Settings a definition leaves out get the collection defaults.
    expect(await findStepDoc(workflow.steps[1].step)).toMatchObject({
      retryOnFailure: false,
      maxRetries: 3,
      retryDelay: 1000,
    })
    expect(await findWorkflow(twoStepWorkflow.slug)).toMatchObject({
      errorHandling: 'stop',
      maxRetries: 3,
      retryDelay: 1000,
      timeout: 300000,
    })
  })

  it('leaves a workflow with declared settings untouched when its definition has not changed', async () => {
    await boot([retryingWorkflow])
    const before = await findWorkflow(retryingWorkflow.slug)
    const stepIdsBefore = await allIds('automation-steps')

    await boot([retryingWorkflow])

    expect(await findWorkflow(retryingWorkflow.slug)).toEqual(before)
    expect(await allIds('automation-steps')).toEqual(stepIdsBefore)
  })

  it('updates the stored workflow in place when its declared workflow settings change', async () => {
    await boot([retryingWorkflow])
    const before = await findWorkflow(retryingWorkflow.slug)

    await boot([{ ...retryingWorkflow, errorHandling: 'continue', maxRetries: 0, retryDelay: 0, timeout: 0 }])
    const after = await findWorkflow(retryingWorkflow.slug)

    expect(after.id).toBe(before.id)
    expect(after).toMatchObject({ errorHandling: 'continue', maxRetries: 0, retryDelay: 0, timeout: 0 })
    // Neither a trigger nor a step changed, so the same documents are referenced.
    expect(after.triggers).toEqual(before.triggers)
    expect(after.steps.map((step: any) => step.step)).toEqual(before.steps.map((step: any) => step.step))
  })

  it('adds settings to a workflow that was seeded without them', async () => {
    await boot([{ ...twoStepWorkflow, slug: retryingWorkflow.slug }])
    const before = await findWorkflow(retryingWorkflow.slug)

    await boot([retryingWorkflow])
    const after = await findWorkflow(retryingWorkflow.slug)

    expect(after.id).toBe(before.id)
    expect(after).toMatchObject({ errorHandling: 'retry', maxRetries: 5, retryDelay: 250, timeout: 60000 })
    expect(await findStepDoc(after.steps[0].step)).toMatchObject({
      retryOnFailure: true,
      maxRetries: 2,
      retryDelay: 10,
    })
    // Only the step whose retry settings changed got a new step document.
    expect(after.steps[0].step).not.toBe(before.steps[0].step)
    expect(after.steps[1].step).toBe(before.steps[1].step)
    expect(await allIds('automation-steps')).toHaveLength(2)
  })

  it('replaces the step document when a declared step retry setting changes', async () => {
    await boot([retryingWorkflow])
    const before = await findWorkflow(retryingWorkflow.slug)

    await boot([
      {
        ...retryingWorkflow,
        steps: [{ ...retryingWorkflow.steps[0], maxRetries: 7 }, retryingWorkflow.steps[1]],
      },
    ])
    const after = await findWorkflow(retryingWorkflow.slug)

    expect(after.id).toBe(before.id)
    expect(after.steps[0].step).not.toBe(before.steps[0].step)
    expect(after.steps[1].step).toBe(before.steps[1].step)
    expect(await findStepDoc(after.steps[0].step)).toMatchObject({
      retryOnFailure: true,
      maxRetries: 7,
      retryDelay: 10,
    })
    expect(await allIds('automation-steps')).toHaveLength(2)
  })

  it('restores a declared setting that was changed on the stored workflow', async () => {
    await boot([retryingWorkflow])
    const before = await findWorkflow(retryingWorkflow.slug)
    await payload!.update({
      collection: 'workflows',
      id: before.id,
      data: { enabled: false, errorHandling: 'stop', timeout: 1 },
    })

    await boot([retryingWorkflow])
    const restored = await findWorkflow(retryingWorkflow.slug)

    expect(restored).toMatchObject({ errorHandling: 'retry', timeout: 60000 })
    // `enabled` is not part of a seed definition and stays as stored.
    expect(restored.enabled).toBe(false)
  })

  it('keeps retry settings the definition does not declare when it replaces a step document', async () => {
    await boot([twoStepWorkflow])
    const before = await findWorkflow(twoStepWorkflow.slug)
    // Seeded steps refuse edits through the admin panel and the API, so this
    // edit can only come from code that bypasses access control.
    await payload!.update({
      collection: 'automation-steps',
      id: before.steps[0].step,
      data: { retryOnFailure: true, maxRetries: 9, retryDelay: 20 },
    })

    // The definition is silent about retries, so the patched step still matches.
    await boot([twoStepWorkflow])
    expect((await findWorkflow(twoStepWorkflow.slug)).steps[0].step).toBe(before.steps[0].step)

    await boot([
      {
        ...twoStepWorkflow,
        steps: [{ ...twoStepWorkflow.steps[0], input: { message: 'v2' } }, twoStepWorkflow.steps[1]],
      },
    ])
    const after = await findWorkflow(twoStepWorkflow.slug)

    expect(after.steps[0].step).not.toBe(before.steps[0].step)
    expect(await findStepDoc(after.steps[0].step)).toMatchObject({
      config: { message: 'v2' },
      retryOnFailure: true,
      maxRetries: 9,
      retryDelay: 20,
    })
  })

  it('retries a failing step of a seeded workflow with the declared settings', async () => {
    let calls = 0
    const failsOnceTask: TaskConfig<string> = {
      slug: 'fails-once-step',
      label: 'Fails once',
      handler: () => {
        calls += 1
        return calls === 1
          ? Promise.reject(new Error('first attempt fails'))
          : Promise.resolve({ output: { calls }, state: 'succeeded' })
      },
    }
    payload = await getTestPayload(
      buildTestConfig({
        dbFile,
        pluginOptions: { steps: [noopTask, failsOnceTask] },
        seedWorkflows: [
          {
            slug: 'test-seeded-retry',
            name: 'Seeded retry',
            triggers: [{ type: 'collection-hook', parameters: { collectionSlug: 'posts', hook: 'afterChange' } }],
            steps: [
              { name: 'Flaky', slug: 'flaky', type: failsOnceTask.slug, retryOnFailure: true, maxRetries: 1, retryDelay: 0 },
            ],
          },
        ],
      }),
    )

    await payload.create({ collection: 'posts', data: {} })

    const { docs } = await payload.find({ collection: 'workflow-runs', depth: 0 })
    expect(docs).toHaveLength(1)
    const run = docs[0] as Record<string, any>
    expect(run.status).toBe('completed')
    expect(run.stepResults[0]).toMatchObject({ attempts: 2, status: 'succeeded' })
    expect(calls).toBe(2)
  })

  it('stores a seeded workflow as published, not as a draft nobody can publish', async () => {
    await boot([singleTriggerWorkflow])

    expect((await findWorkflow(singleTriggerWorkflow.slug))._status).toBe('published')
  })

  it('publishes a seeded workflow that an earlier version stored as a draft', async () => {
    await boot([singleTriggerWorkflow])
    const seeded = await findWorkflow(singleTriggerWorkflow.slug)
    // What versions up to 0.9.0 left behind: the same workflow, as a draft.
    await payload!.update({ collection: 'workflows', id: seeded.id, data: { _status: 'draft' } })
    expect((await findWorkflow(singleTriggerWorkflow.slug))._status).toBe('draft')

    await boot([singleTriggerWorkflow])

    const after = await findWorkflow(singleTriggerWorkflow.slug)
    expect(after._status).toBe('published')
    expect(after.triggers).toEqual(seeded.triggers)
    expect(after.steps.map((entry: { step: unknown }) => entry.step)).toEqual(
      seeded.steps.map((entry: { step: unknown }) => entry.step)
    )
  })

  it('keeps a seeded workflow published when its definition changes', async () => {
    await boot([singleTriggerWorkflow])
    await boot([{ ...singleTriggerWorkflow, name: 'Renamed' }])

    const after = await findWorkflow(singleTriggerWorkflow.slug)
    expect(after.name).toBe('Renamed')
    expect(after._status).toBe('published')
  })

  it('names the collection and the plugin option when a hook trigger is on a collection the plugin does not listen to', async () => {
    await boot([])
    const errors = await seedCapturingErrors([
      {
        ...singleTriggerWorkflow,
        triggers: [{ type: 'collection-hook', parameters: { collectionSlug: 'pages', hook: 'afterChange' } }],
      },
    ])

    expect(errors).toHaveLength(1)
    expect(String(errors[0].details.error)).toContain('the collection "pages"')
    expect(String(errors[0].details.error)).toContain('collectionTriggers')
    expect(await payload!.count({ collection: 'automation-triggers' })).toMatchObject({ totalDocs: 0 })
    expect(await payload!.count({ collection: 'workflows' })).toMatchObject({ totalDocs: 0 })
  })

  it('names the global and the plugin option when a hook trigger is on a global the plugin does not listen to', async () => {
    await boot([])
    const errors = await seedCapturingErrors([
      {
        ...singleTriggerWorkflow,
        triggers: [{ type: 'global-hook', parameters: { globalSlug: 'footer', hook: 'afterChange' } }],
      },
    ])

    expect(errors).toHaveLength(1)
    expect(String(errors[0].details.error)).toContain('the global "footer"')
    expect(String(errors[0].details.error)).toContain('globalTriggers')
  })
})
