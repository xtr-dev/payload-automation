import fs from 'fs'
import http from 'http'
import type { AddressInfo } from 'net'
import os from 'os'
import path from 'path'
import { getPayload, type Payload, type TaskConfig } from 'payload'
import { afterEach, describe, expect, it } from 'vitest'

import { CreateDocumentStepTask, HttpRequestStepTask } from '../../src/steps/index.js'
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

// Inputs the capture step's handler received, in the order it ran.
const captured: Array<Record<string, unknown>> = []
const captureTask: TaskConfig<string> = {
  slug: 'capture-step',
  label: 'Capture',
  handler: ({ input }) => {
    captured.push(input as Record<string, unknown>)
    return Promise.resolve({ output: {}, state: 'succeeded' })
  },
}

type StoredRun = {
  context?: unknown
  error?: string
  status: string
  stepResults?: Array<{ error?: string; input?: Record<string, unknown>; status: string }>
}

/** Every value stored anywhere in `value` under the key `key`. */
const valuesOfKey = (value: unknown, key: string, found: unknown[] = []): unknown[] => {
  if (Array.isArray(value)) {
    value.forEach((item) => valuesOfKey(item, key, found))
  } else if (value && typeof value === 'object') {
    for (const [name, child] of Object.entries(value)) {
      if (name === key) {
        found.push(child)
      }
      valuesOfKey(child, key, found)
    }
  }
  return found
}

describe('step inputs with keys named like auth secrets', () => {
  let dbFile: string
  let payload: Payload | undefined
  let server: http.Server | undefined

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

  const start = async (jobs?: { deleteJobOnComplete: boolean }): Promise<Payload> => {
    dbFile = path.join(os.tmpdir(), `payload-automation-secret-inputs-${uniqueId()}.db`)
    captured.length = 0
    payload = await getPayload({
      config: buildTestConfig({
        dbFile,
        jobs: jobs ? { ...jobs, tasks: [] } : undefined,
        pluginOptions: {
          collectionTriggers: { posts: true, users: true },
          // The HTTP steps below call a server on this machine.
          httpStep: { allowInternalAddresses: ['127.0.0.1'] },
          steps: [noopTask, captureTask, CreateDocumentStepTask, HttpRequestStepTask],
        },
      }),
      key: uniqueId(),
    })
    return payload
  }

  /** A workflow with one step of `type` and `config`, triggered by afterChange on `collectionSlug`. */
  const createWorkflow = async (collectionSlug: string, type: string, config: Record<string, unknown>) => {
    const trigger = await payload!.create({
      collection: 'automation-triggers',
      data: { name: `${collectionSlug} afterChange`, type: 'collection-hook', collectionSlug, hook: 'afterChange' },
    })
    const step = await payload!.create({ collection: 'automation-steps', data: { name: 'the step', type, config } })
    await payload!.create({
      collection: 'workflows',
      data: {
        _status: 'published',
        name: 'secret inputs',
        slug: `secret-inputs-${uniqueId()}`,
        steps: [{ slug: 'the-step', step: step.id, stepName: 'the step' }],
        triggers: [trigger.id],
      },
    })
  }

  const onlyRun = async (): Promise<StoredRun> => {
    const { docs } = await payload!.find({ collection: 'workflow-runs', depth: 0 })
    expect(docs).toHaveLength(1)
    return docs[0] as unknown as StoredRun
  }

  it('hands the step the values its own configuration holds, and stores none of them', async () => {
    await start({ deleteJobOnComplete: false })
    await createWorkflow('posts', captureTask.slug, {
      apiKey: 'authored-api-key',
      authentication: { type: 'basic', password: 'authored-password', username: 'authored-user' },
      rows: [{ hash: 'authored-hash', label: 'first' }],
    })

    await payload!.create({ collection: 'posts', data: {} })

    expect(captured).toEqual([
      {
        apiKey: 'authored-api-key',
        authentication: { type: 'basic', password: 'authored-password', username: 'authored-user' },
        rows: [{ hash: 'authored-hash', label: 'first' }],
      },
    ])

    const run = await onlyRun()
    expect(run.status).toBe('completed')
    // A placeholder shows where the configuration holds a value.
    expect(run.stepResults?.[0]?.input).toEqual({
      apiKey: '[redacted]',
      authentication: { type: 'basic', password: '[redacted]', username: 'authored-user' },
      rows: [{ hash: '[redacted]', label: 'first' }],
    })
    const jobs = await payload!.find({ collection: 'payload-jobs', depth: 0 })
    expect(jobs.docs.length).toBeGreaterThan(0)
    const stored = JSON.stringify({ jobs: jobs.docs, run })
    for (const secret of ['authored-api-key', 'authored-password', 'authored-hash']) {
      expect(stored).not.toContain(secret)
    }
  })

  it('still keeps the auth secrets of a trigger document out of the step, under any key', async () => {
    await start()
    await createWorkflow('users', captureTask.slug, {
      copy: '{{trigger.previousDoc}}',
      // Shows that the trigger document really carries the hash, so its
      // absence from the input below is the cleaning at work.
      hashPresent: '{{$exists(trigger.previousDoc.hash)}}',
      nested: { list: ['{{trigger.previousDoc}}'] },
      // A key the author wrote does not open the value below it: the
      // document an expression puts there is still cleaned.
      password: '{{trigger.previousDoc}}',
      whole: '{{trigger}}',
    })
    const user = await payload!.create({
      collection: 'users',
      data: { email: `author-${uniqueId()}@example.com`, password: 'first-password' },
    })
    captured.length = 0

    await payload!.update({ id: user.id, collection: 'users', data: { password: 'second-password' } })

    expect(captured).toHaveLength(1)
    const input = captured[0]
    expect(input.hashPresent).toBe(true)
    // The document itself arrives, so the keys below were removed from it
    // rather than the whole value being absent.
    expect((input.copy as { email?: string }).email).toBe(user.email)
    expect((input.password as { email?: string }).email).toBe(user.email)
    for (const key of ['hash', 'salt', 'apiKey', 'resetPasswordToken']) {
      expect(valuesOfKey(input, key)).toEqual([])
    }
    // Only the key the author wrote is left, holding the cleaned document.
    expect(valuesOfKey(input, 'password')).toEqual([input.password])
    expect(JSON.stringify(input)).not.toContain('second-password')
  })

  it('lets a create-document step set the password of a new user', async () => {
    await start()
    const email = `created-${uniqueId()}@example.com`
    await createWorkflow('posts', CreateDocumentStepTask.slug, {
      collectionSlug: 'users',
      data: { email, password: 'authored-password' },
    })

    await payload!.create({ collection: 'posts', data: {} })

    const run = await onlyRun()
    expect(run.stepResults?.[0]?.error ?? undefined).toBeUndefined()
    expect(run.status).toBe('completed')
    const login = await payload!.login({ collection: 'users', data: { email, password: 'authored-password' } })
    expect(login.user.email).toBe(email)
    expect(run.stepResults?.[0]?.input).toEqual({ collectionSlug: 'users', data: { email, password: '[redacted]' } })
    expect(JSON.stringify(run)).not.toContain('authored-password')
  })

  it('sends the Authorization header of basic authentication', async () => {
    const received: Array<string | undefined> = []
    server = http.createServer((req, res) => {
      received.push(req.headers.authorization)
      res.end('ok')
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    await start()
    await createWorkflow('posts', HttpRequestStepTask.slug, {
      authentication: { type: 'basic', password: 'authored-password', username: 'authored-user' },
      url: `http://127.0.0.1:${port}/hook`,
    })

    await payload!.create({ collection: 'posts', data: {} })

    const run = await onlyRun()
    expect(run.status).toBe('completed')
    expect(received).toEqual([`Basic ${Buffer.from('authored-user:authored-password').toString('base64')}`])
    expect(run.stepResults?.[0]?.input?.authentication).toEqual({ type: 'basic', password: '[redacted]', username: 'authored-user' })
    expect(JSON.stringify(run)).not.toContain('authored-password')
  })

  it('records why an HTTP request failed on the run', async () => {
    // A port nothing listens on: the server is closed again before the request.
    const closed = http.createServer()
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
    const { port } = closed.address() as AddressInfo
    await new Promise((resolve) => closed.close(resolve))

    await start()
    await createWorkflow('posts', HttpRequestStepTask.slug, { url: `http://127.0.0.1:${port}/hook` })

    await payload!.create({ collection: 'posts', data: {} })

    const run = await onlyRun()
    expect(run.status).toBe('failed')
    expect(run.stepResults?.[0]?.error).toMatch(/^Network error: .*ECONNREFUSED/)
    expect(run.error).toContain('Network error: ')
  })
})
