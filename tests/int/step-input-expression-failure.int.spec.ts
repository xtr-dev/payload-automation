import fs from 'fs'
import os from 'os'
import path from 'path'
import { getPayload, type Payload, type TaskConfig } from 'payload'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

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

// The inputs the capture step's handler was called with, in call order.
const capturedInputs: Array<Record<string, unknown>> = []
const captureTask: TaskConfig<string> = {
  slug: 'capture-step',
  label: 'Capture',
  handler: ({ input }) => {
    capturedInputs.push(input as Record<string, unknown>)
    return Promise.resolve({ output: {}, state: 'succeeded' })
  },
}

type StoredRun = {
  context?: { steps?: Record<string, { error?: string; state?: string }> }
  error?: string
  status: string
  stepResults?: Array<{ attempts?: number; error?: string; input?: unknown; slug?: string; status?: string }>
}

// `$uppercase` of an object is a JSONata type error, so this expression
// parses and then fails when it is evaluated.
const FAILING_EXPRESSION = '{{$uppercase(trigger.data)}}'

// A step input expression that failed used to reach the step as its own
// `{{ }}` text: the step ran with it (an email to "{{trigger.doc.email}}")
// and the run was stored as completed.
describe('a step input expression that fails', () => {
  let dbFile: string
  let payload: Payload

  beforeEach(async () => {
    capturedInputs.length = 0
    dbFile = path.join(os.tmpdir(), `payload-automation-input-failure-${uniqueId()}.db`)
    payload = await getPayload({
      config: buildTestConfig({ dbFile, pluginOptions: { steps: [noopTask, captureTask] } }),
      key: uniqueId(),
    })
  })

  afterEach(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  /** Creates a workflow with a manual trigger and the given workflow steps, each with its own step document. */
  const createWorkflow = async (
    steps: Array<{ condition?: string; config: Record<string, unknown>; dependsOn?: string[]; slug: string }>,
    settings: Record<string, unknown> = {},
  ): Promise<string> => {
    const trigger = await payload.create({ collection: 'automation-triggers', data: { name: 'manual', type: 'manual' } })
    const workflowSteps = []
    for (const step of steps) {
      const doc = await payload.create({
        collection: 'automation-steps',
        data: { name: step.slug, type: captureTask.slug, config: step.config, retryOnFailure: true, maxRetries: 2, retryDelay: 0 },
      })
      workflowSteps.push({
        step: doc.id,
        slug: step.slug,
        stepName: step.slug,
        condition: step.condition,
        dependencies: (step.dependsOn ?? []).map((slug) => ({ slug })),
      })
    }
    const workflow = await payload.create({
      collection: 'workflows',
      data: { _status: 'published', name: 'input failure', slug: `input-failure-${uniqueId()}`, triggers: [trigger.id], steps: workflowSteps, ...settings },
    })
    return String(workflow.id)
  }

  const onlyRun = async (): Promise<StoredRun> => {
    const { docs } = await payload.find({ collection: 'workflow-runs', depth: 0 })
    expect(docs).toHaveLength(1)
    return docs[0] as unknown as StoredRun
  }

  it('fails the step without calling its handler, and fails the run', async () => {
    const workflowId = await createWorkflow([{ slug: 'send', config: { to: FAILING_EXPRESSION, subject: 'Hello' } }])

    const result = await triggerWorkflowById(payload, workflowId, 'manual', { email: 'a@example.com' })

    expect(capturedInputs).toHaveLength(0)
    expect(result.status).toBe('failed')
    expect(result.error).toContain('The expression in input "to" could not be evaluated')
    const run = await onlyRun()
    expect(run.status).toBe('failed')
    expect(run.stepResults?.[0]).toMatchObject({ slug: 'send', status: 'failed' })
    expect(run.stepResults?.[0].error).toContain('input "to"')
    // The step's retry policy is for attempts; no attempt was made.
    expect(run.stepResults?.[0].attempts ?? 0).toBe(0)
    expect(run.context?.steps?.send).toMatchObject({ state: 'failed' })
  })

  it('fails the step for an expression that does not parse', async () => {
    const workflowId = await createWorkflow([{ slug: 'send', config: { body: { id: '{{trigger.data.id.(}}' } } }])

    const result = await triggerWorkflowById(payload, workflowId, 'manual', { id: 1 })

    expect(capturedInputs).toHaveLength(0)
    expect(result.status).toBe('failed')
    expect((await onlyRun()).stepResults?.[0].error).toContain('input "body.id"')
  })

  it("is handled like any failed step under errorHandling: 'continue'", async () => {
    const workflowId = await createWorkflow(
      [
        { slug: 'broken', config: { to: FAILING_EXPRESSION } },
        { slug: 'dependent', config: { label: 'dependent' }, dependsOn: ['broken'] },
        { slug: 'handler', config: { label: 'handler' }, dependsOn: ['broken'], condition: 'steps.broken.state = "failed"' },
        { slug: 'independent', config: { label: 'independent' } },
      ],
      { errorHandling: 'continue' },
    )

    const result = await triggerWorkflowById(payload, workflowId, 'manual', {})

    expect(result.status).toBe('triggered')
    const run = await onlyRun()
    expect(run.status).toBe('completed')
    const statusOf = (slug: string) => run.stepResults?.find((step) => step.slug === slug)?.status
    expect(statusOf('broken')).toBe('failed')
    expect(statusOf('dependent')).toBe('skipped')
    expect(statusOf('handler')).toBe('succeeded')
    expect(statusOf('independent')).toBe('succeeded')
    expect(capturedInputs.map((input) => input.label).sort()).toEqual(['handler', 'independent'])
  })

  it('still passes text that is not wrapped as a whole, and leaves out a key whose expression finds nothing', async () => {
    const workflowId = await createWorkflow([
      {
        slug: 'send',
        config: {
          greeting: '{{name}}, welcome',
          id: '{{trigger.data.id}}',
          note: 'Order {{trigger.data.id}}',
          nothing: '{{trigger.data.missing.deeper}}',
          // Text that starts and ends with braces is one expression; a
          // JSONata string is how such text is passed as written.
          template: '{{"{{name}}, welcome to {{site}}"}}',
        },
      },
    ])

    const result = await triggerWorkflowById(payload, workflowId, 'manual', { id: 5 })

    expect(result.status).toBe('triggered')
    expect(capturedInputs).toHaveLength(1)
    expect(capturedInputs[0]).toMatchObject({
      greeting: '{{name}}, welcome',
      id: 5,
      note: 'Order {{trigger.data.id}}',
      template: '{{name}}, welcome to {{site}}',
    })
    expect(capturedInputs[0].nothing).toBeUndefined()
  })
})
