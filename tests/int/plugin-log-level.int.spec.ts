import fs from 'fs'
import os from 'os'
import path from 'path'
import { getPayload, type Payload } from 'payload'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildTestConfig } from './build-test-config.js'
import { getPluginLogger } from '../../src/plugin/logger.js'

const uniqueId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

const removeDbFile = (dbFile: string) => {
  for (const suffix of ['', '-shm', '-wal']) {
    const file = `${dbFile}${suffix}`
    if (fs.existsSync(file)) {
      fs.rmSync(file)
    }
  }
}

/** The messages a logger method spy was called with, whatever came before them. */
const messagesOf = (spy: { mock: { calls: unknown[][] } }): string[] =>
  spy.mock.calls.map((call) => call.find((argument) => typeof argument === 'string') as string)

// PAYLOAD_AUTOMATION_LOG_LEVEL is documented as the level of the plugin's own
// log lines. A workflow started by a hook used to log through Payload's
// logger instead, so its lines followed Payload's level and ignored the
// variable.
describe('PAYLOAD_AUTOMATION_LOG_LEVEL and hook-triggered workflows', () => {
  let dbFile: string
  let payload: Payload

  const boot = async () => {
    payload = await getPayload({
      config: buildTestConfig({
        dbFile,
        seedWorkflows: [
          {
            slug: 'log-level',
            name: 'Log level',
            triggers: [{ type: 'collection-hook', parameters: { collectionSlug: 'posts', hook: 'afterChange' } }],
            steps: [{ name: 'Noop', slug: 'noop', type: 'noop-step', input: {} }],
          },
        ],
      }),
      key: uniqueId(),
    })
  }

  beforeEach(() => {
    dbFile = path.join(os.tmpdir(), `payload-automation-log-level-${uniqueId()}.db`)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await payload.destroy()
    removeDbFile(dbFile)
  })

  it('gives the plugin logger the level of the variable, and warn without it', async () => {
    vi.stubEnv('PAYLOAD_AUTOMATION_LOG_LEVEL', 'debug')
    await boot()
    expect(getPluginLogger(payload).level).toBe('debug')
    await payload.destroy()

    vi.stubEnv('PAYLOAD_AUTOMATION_LOG_LEVEL', '')
    await boot()
    expect(getPluginLogger(payload).level).toBe('warn')
  })

  it('starts at warn when the variable does not hold a log level', async () => {
    vi.stubEnv('PAYLOAD_AUTOMATION_LOG_LEVEL', 'verbose')
    await boot()
    expect(getPluginLogger(payload).level).toBe('warn')
  })

  it('logs a hook-triggered run through the plugin logger, not through Payload\'s', async () => {
    await boot()
    const pluginInfo = vi.spyOn(getPluginLogger(payload), 'info')
    const payloadInfo = vi.spyOn(payload.logger, 'info')

    await payload.create({ collection: 'posts', data: {} })

    expect(await payload.count({ collection: 'workflow-runs' })).toMatchObject({ totalDocs: 1 })
    expect(messagesOf(pluginInfo)).toEqual(
      expect.arrayContaining(['Starting workflow execution', 'Workflow executed successfully'])
    )
    const fromPlugin = messagesOf(payloadInfo).filter((message) => /workflow/i.test(message ?? ''))
    expect(fromPlugin).toEqual([])
  })
})
