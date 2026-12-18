import { afterEach, describe, expect, it, vi } from 'vitest'

import { getConfigLogger } from './logger.js'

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
