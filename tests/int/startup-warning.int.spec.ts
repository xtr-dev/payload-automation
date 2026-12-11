import fs from 'fs'
import os from 'os'
import path from 'path'
import { supportsTransactions } from '@xtr-dev/payload-tx'
import { type Config, getPayload, type Payload } from 'payload'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildTestConfig } from './build-test-config.js'

const uniqueId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

const removeDbFile = (dbFile: string) => {
  for (const suffix of ['', '-shm', '-wal']) {
    fs.rmSync(`${dbFile}${suffix}`, { force: true })
  }
}

type LogLine = { error?: string; level: number; msg?: string }

// Pino's numeric levels.
const WARN = 40
const DEBUG = 20

describe('startup check for database transactions', () => {
  let dbFile: string
  let payload: Payload | undefined
  let logLines: LogLine[]

  /** Sends everything Payload logs to `logLines` instead of the console. */
  const captureLogs: NonNullable<Config['plugins']>[number] = (config) => ({
    ...config,
    logger: {
      destination: { write: (line: string) => void logLines.push(JSON.parse(line) as LogLine) },
      options: { level: 'debug' },
    },
  })

  const init = async (options: { prePlugins?: Config['plugins']; transactions: boolean }) => {
    dbFile = path.join(os.tmpdir(), `payload-automation-startup-${uniqueId()}.db`)
    payload = await getPayload({
      config: buildTestConfig({
        dbFile,
        prePlugins: [captureLogs, ...(options.prePlugins ?? [])],
        transactions: options.transactions,
      }),
      key: uniqueId(),
    })
    return payload
  }

  const transactionWarnings = () =>
    logLines.filter((line) => line.level === WARN && line.msg?.includes('PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING'))

  beforeEach(() => {
    logLines = []
    // The test run silences the warning (see vitest.config.ts).
    vi.stubEnv('PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING', '')
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await payload?.destroy()
    payload = undefined
    removeDbFile(dbFile)
  })

  it('warns once, naming the plugin, when the database has no transactions', async () => {
    await init({ transactions: false })

    const warnings = transactionWarnings()
    expect(warnings).toHaveLength(1)
    expect(warnings[0].msg).toContain('not atomic')
    expect(warnings[0].msg).toContain('Reported for: @xtr-dev/payload-automation.')
  })

  it('does not warn when the database has transactions', async () => {
    const instance = await init({ transactions: true })

    expect(await supportsTransactions(instance)).toBe(true)
    expect(transactionWarnings()).toEqual([])
  })

  it('does not warn when the host has silenced the warning', async () => {
    vi.stubEnv('PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING', 'true')

    await init({ transactions: false })

    expect(transactionWarnings()).toEqual([])
  })

  it('starts the plugin as usual when the check itself fails', async () => {
    // Makes the first attempt to open a transaction fail, which is the
    // startup check: the host's onInit runs before the plugin's.
    const failingCheck: NonNullable<Config['plugins']>[number] = (config) => ({
      ...config,
      onInit: async (instance) => {
        await config.onInit?.(instance)
        const beginTransaction = instance.db.beginTransaction
        instance.db.beginTransaction = () => {
          instance.db.beginTransaction = beginTransaction
          return Promise.reject(new Error('the database refused to open a transaction'))
        }
      },
    })

    // The failure is only reported at debug level.
    vi.stubEnv('PAYLOAD_AUTOMATION_LOG_LEVEL', 'debug')

    const instance = await init({ prePlugins: [failingCheck], transactions: true })

    expect(transactionWarnings()).toEqual([])
    expect(logLines.filter((line) => line.msg === 'Could not check whether the database supports transactions')).toEqual([
      expect.objectContaining({ error: 'the database refused to open a transaction', level: DEBUG }),
    ])
    // The plugin is fully set up: its collections work and so does a later check.
    await instance.create({ collection: 'automation-triggers', data: { name: 'manual', type: 'manual' } })
    expect(await supportsTransactions(instance)).toBe(true)
  })
})
