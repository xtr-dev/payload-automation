import type { Payload } from 'payload'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { getConfigLogger, getPluginLogger } from './logger.js'

// The config-time logger writes with console while the plugin builds the
// Payload config. The README documents one variable, PAYLOAD_AUTOMATION_LOG_LEVEL,
// with seven levels, and says any other value counts as `warn`. These tests
// hold the config-time logger to the same rules as the run-time logger.
function writtenLevels(): string[] {
  const written: string[] = []
  for (const method of ['debug', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {
      written.push(method)
    })
  }
  const logger = getConfigLogger()
  logger.debug('d')
  logger.info('i')
  logger.warn('w')
  logger.error('e')
  return written
}

describe('config-time logger', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it.each([
    ['trace', ['debug', 'info', 'warn', 'error']],
    ['debug', ['debug', 'info', 'warn', 'error']],
    ['info', ['info', 'warn', 'error']],
    ['warn', ['warn', 'error']],
    ['error', ['error']],
    ['fatal', []],
    ['silent', []],
  ])('PAYLOAD_AUTOMATION_LOG_LEVEL=%s writes %j', (level, expected) => {
    vi.stubEnv('PAYLOAD_AUTOMATION_CONFIG_LOG_LEVEL', '')
    vi.stubEnv('PAYLOAD_AUTOMATION_LOG_LEVEL', level)
    expect(writtenLevels()).toEqual(expected)
  })

  it('treats an unknown value as warn', () => {
    vi.stubEnv('PAYLOAD_AUTOMATION_CONFIG_LOG_LEVEL', '')
    vi.stubEnv('PAYLOAD_AUTOMATION_LOG_LEVEL', 'verbose')
    expect(writtenLevels()).toEqual(['warn', 'error'])
  })

  it('still reads PAYLOAD_AUTOMATION_CONFIG_LOG_LEVEL, with the same levels', () => {
    vi.stubEnv('PAYLOAD_AUTOMATION_CONFIG_LOG_LEVEL', 'fatal')
    vi.stubEnv('PAYLOAD_AUTOMATION_LOG_LEVEL', 'debug')
    expect(writtenLevels()).toEqual([])
  })
})

// The run-time logger is a child of Payload's logger. These tests read the
// level it is created with: the `debug` plugin option logs its lines at
// info, so `debug: true` must make the plugin logger write info lines.
function childLevel(pluginConfig: Record<string, unknown>): string {
  let level = ''
  const child = { warn: () => {} }
  const payload = {
    config: { custom: { pluginConfigs: { '@xtr-dev/payload-automation': pluginConfig } } },
    logger: {
      child: (_bindings: unknown, options: { level: string }) => {
        level = options.level
        return child
      },
    },
  } as unknown as Payload
  getPluginLogger(payload)
  return level
}

describe('run-time logger and the debug option', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('logs at warn by default', () => {
    vi.stubEnv('PAYLOAD_AUTOMATION_LOG_LEVEL', '')
    expect(childLevel({})).toBe('warn')
  })

  it('logs at info when debug is true', () => {
    vi.stubEnv('PAYLOAD_AUTOMATION_LOG_LEVEL', '')
    expect(childLevel({ debug: true })).toBe('info')
  })

  it('lowers a more severe PAYLOAD_AUTOMATION_LOG_LEVEL to info when debug is true', () => {
    vi.stubEnv('PAYLOAD_AUTOMATION_LOG_LEVEL', 'error')
    expect(childLevel({ debug: true })).toBe('info')
  })

  it('keeps a more verbose PAYLOAD_AUTOMATION_LOG_LEVEL when debug is true', () => {
    vi.stubEnv('PAYLOAD_AUTOMATION_LOG_LEVEL', 'trace')
    expect(childLevel({ debug: true })).toBe('trace')
  })
})
