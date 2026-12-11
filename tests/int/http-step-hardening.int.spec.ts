import type { AddressInfo } from 'net'

import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { type Config, getPayload, type Payload, type TaskConfig } from 'payload'
import { afterEach, describe, expect, it } from 'vitest'

import { retryWorkflowRun } from '../../src/exports/server.js'
import { HttpRequestStepTask } from '../../src/steps/index.js'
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

type StoredRun = {
  context?: { steps?: Record<string, { input?: Record<string, unknown> }> }
  error?: string
  id: number | string
  status: string
  stepResults?: Array<{ error?: string; input?: Record<string, unknown>; output?: Record<string, unknown>; status: string }>
}

// Inputs the capture step's handler received, in the order it ran.
const captured: Array<Record<string, unknown>> = []
const captureHandler: TaskConfig<string>['handler'] = ({ input }) => {
  captured.push(input as Record<string, unknown>)
  return Promise.resolve({ output: {}, state: 'succeeded' })
}
const captureTask: TaskConfig<string> = { slug: 'capture-step', handler: captureHandler, label: 'Capture' }

/**
 * A plugin listed after the workflows plugin that replaces the capture
 * step's handler. The workflows plugin has already wrapped the handlers it
 * found, so this one is a handler it cannot hand an input to in memory: it
 * only ever sees the input stored on its job.
 */
const replaceCaptureHandler = (config: Config): Config => ({
  ...config,
  jobs: {
    ...config.jobs,
    tasks: (config.jobs?.tasks ?? []).map((task) =>
      task.slug === captureTask.slug ? { ...task, handler: captureHandler } : task),
  },
})

describe('HTTP request step', () => {
  let dbFile: string
  let payload: Payload | undefined
  let server: http.Server | undefined
  // The Authorization and X-API-Key headers of every request the server got.
  let received: Array<{ apiKey?: string | string[]; authorization?: string }>

  afterEach(async () => {
    if (payload) {
      await payload.destroy()
      payload = undefined
    }
    if (server) {
      await new Promise((resolve) => server!.close(resolve))
      server = undefined
    }
    removeDbFile(dbFile)
  })

  /** Starts a server on 127.0.0.1 that answers request number n with `statuses[n]` (the last one from then on). */
  const startServer = async (statuses: number[]): Promise<number> => {
    received = []
    server = http.createServer((req, res) => {
      received.push({ apiKey: req.headers['x-api-key'], authorization: req.headers.authorization })
      res.statusCode = statuses[Math.min(received.length, statuses.length) - 1]
      res.end(`answer ${received.length}`)
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    return (server.address() as AddressInfo).port
  }

  const start = async (options: {
    allowInternalAddresses?: boolean | string[]
    extraPlugins?: Config['plugins']
  } = {}): Promise<Payload> => {
    dbFile = path.join(os.tmpdir(), `payload-automation-http-step-${uniqueId()}.db`)
    captured.length = 0
    payload = await getPayload({
      config: buildTestConfig({
        dbFile,
        extraPlugins: options.extraPlugins,
        // Jobs are kept, so the tests can look at what a job stores.
        jobs: { deleteJobOnComplete: false, tasks: [] },
        pluginOptions: {
          httpStep: { allowInternalAddresses: options.allowInternalAddresses },
          steps: [noopTask, captureTask, HttpRequestStepTask],
        },
      }),
      key: uniqueId(),
    })
    return payload
  }

  /** A workflow with one step of `type` and `config`, triggered by afterChange on posts. */
  const createWorkflow = async (type: string, config: Record<string, unknown>) => {
    const trigger = await payload!.create({
      collection: 'automation-triggers',
      data: { name: 'posts afterChange', type: 'collection-hook', collectionSlug: 'posts', hook: 'afterChange' },
    })
    const step = await payload!.create({ collection: 'automation-steps', data: { name: 'the step', type, config } })
    await payload!.create({
      collection: 'workflows',
      data: {
        _status: 'published',
        name: 'http step',
        slug: `http-step-${uniqueId()}`,
        steps: [{ slug: 'the-step', step: step.id, stepName: 'the step' }],
        triggers: [trigger.id],
      },
    })
  }

  const runs = async (): Promise<StoredRun[]> => {
    const { docs } = await payload!.find({ collection: 'workflow-runs', depth: 0, sort: 'createdAt' })
    return docs as unknown as StoredRun[]
  }

  /** Everything the database holds about runs and jobs, as text to search for a secret. */
  const everythingStored = async (): Promise<string> => {
    const jobs = await payload!.find({ collection: 'payload-jobs', depth: 0, limit: 100 })
    expect(jobs.docs.length).toBeGreaterThan(0)
    return JSON.stringify({ jobs: jobs.docs, runs: await runs() })
  }

  it('fails the run on a 5xx response, with the status as the error', async () => {
    const port = await startServer([500])
    await start({ allowInternalAddresses: ['127.0.0.1'] })
    await createWorkflow(HttpRequestStepTask.slug, { url: `http://127.0.0.1:${port}/hook` })

    await payload!.create({ collection: 'posts', data: {} })

    const [run] = await runs()
    expect(run.status).toBe('failed')
    expect(run.stepResults?.[0]?.error).toBe('HTTP 500 Internal Server Error')
    expect(received).toHaveLength(1)
  })

  it('completes the run on a 5xx response when the step sets failOnErrorStatus: false', async () => {
    const port = await startServer([500])
    await start({ allowInternalAddresses: ['127.0.0.1'] })
    await createWorkflow(HttpRequestStepTask.slug, { failOnErrorStatus: false, url: `http://127.0.0.1:${port}/hook` })

    await payload!.create({ collection: 'posts', data: {} })

    const [run] = await runs()
    expect(run.status).toBe('completed')
    expect(run.stepResults?.[0]?.output).toMatchObject({ body: 'answer 1', status: 500 })
  })

  it('refuses a request to this machine unless the plugin option allows it', async () => {
    const port = await startServer([200])
    await start()
    await createWorkflow(HttpRequestStepTask.slug, { url: `http://127.0.0.1:${port}/hook` })

    await payload!.create({ collection: 'posts', data: {} })

    const [run] = await runs()
    expect(run.status).toBe('failed')
    expect(run.stepResults?.[0]?.error).toMatch(/^Request refused: "127\.0\.0\.1", a loopback address/)
    expect(received).toHaveLength(0)
  })

  it('rejects an allowInternalAddresses entry that is no address, range or host name when the config is built', async () => {
    dbFile = path.join(os.tmpdir(), `payload-automation-http-step-${uniqueId()}.db`)
    await expect(
      buildTestConfig({ dbFile, pluginOptions: { httpStep: { allowInternalAddresses: ['10.0.0.0/40'] } } })
    ).rejects.toThrow(/allowInternalAddresses/)
  })

  it('sends the credentials and stores a placeholder in their place', async () => {
    const port = await startServer([200])
    await start({ allowInternalAddresses: ['127.0.0.1'] })
    await createWorkflow(HttpRequestStepTask.slug, {
      authentication: { type: 'bearer', token: 'secret-bearer-token' },
      headers: { 'X-API-Key': 'secret-api-key', 'X-Trace': 'visible-trace' },
      url: `http://user:secret-url-password@127.0.0.1:${port}/hook`,
    })

    await payload!.create({ collection: 'posts', data: {} })

    expect(received).toEqual([{ apiKey: 'secret-api-key', authorization: 'Bearer secret-bearer-token' }])
    const [run] = await runs()
    expect(run.status).toBe('completed')
    const expected = {
      authentication: { type: 'bearer', token: '[redacted]' },
      headers: { 'X-API-Key': '[redacted]', 'X-Trace': 'visible-trace' },
      url: `http://user:[redacted]@127.0.0.1:${port}/hook`,
    }
    expect(run.stepResults?.[0]?.input).toEqual(expected)
    // The run's `context` field never holds a key named `token` at all.
    expect(run.context?.steps?.['the-step']?.input).toEqual({ ...expected, authentication: { type: 'bearer' } })
    const stored = await everythingStored()
    for (const secret of ['secret-bearer-token', 'secret-api-key', 'secret-url-password']) {
      expect(stored).not.toContain(secret)
    }
  })

  it('reads the credentials from the step again when a failed run is retried', async () => {
    const port = await startServer([503, 200])
    await start({ allowInternalAddresses: ['127.0.0.1'] })
    await createWorkflow(HttpRequestStepTask.slug, {
      authentication: { type: 'basic', password: 'secret-password', username: 'me' },
      headers: { Authorization: 'overwritten by the authentication setting' },
      url: `http://127.0.0.1:${port}/hook`,
    })

    await payload!.create({ collection: 'posts', data: {} })
    const [failedRun] = await runs()
    expect(failedRun.status).toBe('failed')
    expect(failedRun.stepResults?.[0]?.error).toBe('HTTP 503 Service Unavailable')

    await retryWorkflowRun(payload!, failedRun.id)

    const basic = `Basic ${Buffer.from('me:secret-password').toString('base64')}`
    expect(received.map((request) => request.authorization)).toEqual([basic, basic])
    const all = await runs()
    expect(all.map((run) => run.status)).toEqual(['failed', 'completed'])
    expect(all[1].stepResults?.[0]?.input?.authentication).toEqual({ type: 'basic', password: '[redacted]', username: 'me' })
    const stored = await everythingStored()
    expect(stored).not.toContain('secret-password')
    expect(stored).not.toContain(Buffer.from('me:secret-password').toString('base64'))
  })

  it('hides the credentials of a custom step on the run, and hands them to its handler', async () => {
    await start()
    await createWorkflow(captureTask.slug, { headers: { Authorization: 'Bearer custom-step-token' } })

    await payload!.create({ collection: 'posts', data: {} })

    expect(captured).toEqual([{ headers: { Authorization: 'Bearer custom-step-token' } }])
    const [run] = await runs()
    expect(run.stepResults?.[0]?.input).toEqual({ headers: { Authorization: '[redacted]' } })
    expect(await everythingStored()).not.toContain('custom-step-token')
  })

  it('gives a handler the plugin could not wrap the real credential through its job, and still hides it on the run', async () => {
    await start({ extraPlugins: [replaceCaptureHandler] })
    await createWorkflow(captureTask.slug, { headers: { Authorization: 'Bearer custom-step-token' }, password: 'authored' })

    await payload!.create({ collection: 'posts', data: {} })

    // Not a placeholder, which the handler would send as if it were the
    // token. Secret-named keys never reach such a handler.
    expect(captured).toEqual([{ headers: { Authorization: 'Bearer custom-step-token' } }])
    const [run] = await runs()
    expect(run.status).toBe('completed')
    expect(run.stepResults?.[0]?.input).toEqual({ headers: { Authorization: '[redacted]' }, password: '[redacted]' })
    expect(JSON.stringify(run)).not.toContain('custom-step-token')
  })
})
