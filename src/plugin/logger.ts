import type { Payload } from 'payload'

import { getSharedState } from '../core/shared-state.js'
import { getPluginConfig } from './get-plugin-config.js'

// The most recently initialised plugin logger. Shared between all copies of
// the plugin in the process (see shared-state.ts): the plugin's onInit runs
// in the copy that built the Payload config, and `getLogger()` called from
// another copy must not report the logger as uninitialised.
const loggerState = getSharedState<{ current: null | Payload['logger'] }>('logger', () => ({
  current: null,
}))

// What PAYLOAD_AUTOMATION_LOG_LEVEL may hold: Pino's levels, from most to
// least verbose, plus `silent` to write nothing.
const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']

// The level the plugin logs at without a (valid) PAYLOAD_AUTOMATION_LOG_LEVEL.
const DEFAULT_LOG_LEVEL = 'warn'

/**
 * The level of the config-time logger. PAYLOAD_AUTOMATION_CONFIG_LOG_LEVEL is
 * an older variable that sets only this logger; it is still read first so
 * hosts that set it keep their output. Any value that is not a level counts
 * as the default, the same as for the run-time logger.
 */
function getConfigLogLevel(): string {
  const configured = process.env.PAYLOAD_AUTOMATION_CONFIG_LOG_LEVEL ||
                     process.env.PAYLOAD_AUTOMATION_LOG_LEVEL ||
                     DEFAULT_LOG_LEVEL
  return LOG_LEVELS.includes(configured) ? configured : DEFAULT_LOG_LEVEL
}

// Whether a line at `lineLevel` is written when the logger is at `loggerLevel`:
// the line must be at least as severe. `silent` is past every line level.
function writes(lineLevel: string, loggerLevel: string): boolean {
  return LOG_LEVELS.indexOf(lineLevel) >= LOG_LEVELS.indexOf(loggerLevel)
}

/**
 * Simple config-time logger for use during plugin configuration
 * Uses console with plugin prefix since Payload logger isn't available yet
 */
const configLogger = {
  debug: <T>(message: string, ...args: T[]) => {
    if (!writes('debug', getConfigLogLevel())) {return}
    console.debug(`[payload-automation] ${message}`, ...args)
  },
  error: <T>(message: string, ...args: T[]) => {
    if (!writes('error', getConfigLogLevel())) {return}
    console.error(`[payload-automation] ${message}`, ...args)
  },
  info: <T>(message: string, ...args: T[]) => {
    if (!writes('info', getConfigLogLevel())) {return}
    console.info(`[payload-automation] ${message}`, ...args)
  },
  warn: <T>(message: string, ...args: T[]) => {
    if (!writes('warn', getConfigLogLevel())) {return}
    console.warn(`[payload-automation] ${message}`, ...args)
  }
}

/**
 * Get a logger for config-time use (before Payload initialization)
 */
export function getConfigLogger() {
  return configLogger
}

// Whether the host set the `debug` plugin option. A Payload instance built
// without this plugin's config has no option to read.
function isDebugEnabled(payload: Payload): boolean {
  try {
    return getPluginConfig(payload).debug === true
  } catch {
    return false
  }
}

/**
 * Initialize the plugin logger using Payload's Pino instance.
 * This creates a child logger with plugin identification, whose level is
 * PAYLOAD_AUTOMATION_LOG_LEVEL and does not depend on the level of Payload's
 * own logger.
 */
function initializeLogger(payload: Payload): Payload['logger'] {
  const configured = process.env.PAYLOAD_AUTOMATION_LOG_LEVEL ||
                     process.env.PAYLOAD_AUTOMATION_LOGGING || // Legacy support
                     DEFAULT_LOG_LEVEL
  // Pino throws on a level it does not know, which would stop Payload from
  // starting over a typo in an environment variable.
  const valid = LOG_LEVELS.includes(configured) ? configured : DEFAULT_LOG_LEVEL
  // The `debug` plugin option logs each step's job and result at info, so it
  // lowers the plugin logger to info. A more verbose level from the
  // environment variable is kept.
  const level = isDebugEnabled(payload) && writes(valid, 'info') ? 'info' : valid

  // The level is an option of the child (second argument). Passed among the
  // bindings (first argument) Pino ignores it and the child logs at its
  // parent's level, which is how the variable had no effect before.
  loggerState.current = payload.logger.child(
    { plugin: '@xtr-dev/payload-automation' },
    { level }
  )
  if (valid !== configured) {
    loggerState.current.warn(
      `PAYLOAD_AUTOMATION_LOG_LEVEL is "${configured}", which is not a log level (${LOG_LEVELS.join(', ')}). Logging at "${DEFAULT_LOG_LEVEL}".`
    )
  }
  return loggerState.current
}

// The plugin logger of each Payload instance, so code that runs on every
// hook call or request does not create a new child logger each time.
const pluginLoggers = new WeakMap<Payload, Payload['logger']>()

/**
 * The plugin's logger for `payload`: a child of Payload's logger whose level
 * is `PAYLOAD_AUTOMATION_LOG_LEVEL` (see `initializeLogger`), created on
 * first use and reused afterwards. Everything the plugin logs while a
 * trigger fires goes through it, so that one variable decides which of the
 * plugin's lines are written, whatever the level of Payload's own logger.
 */
export function getPluginLogger(payload: Payload): Payload['logger'] {
  let logger = pluginLoggers.get(payload)
  if (!logger) {
    logger = initializeLogger(payload)
    pluginLoggers.set(payload, logger)
  }
  return logger
}

/**
 * Get the plugin logger instance
 * Throws error if not initialized
 *
 * @internal Exported for the tests; no other module imports it.
 */
export function getLogger(): Payload['logger'] {
  if (!loggerState.current) {
    throw new Error('@xtr-dev/payload-automation: Logger not initialized. Make sure the plugin is properly configured.')
  }

  return loggerState.current
}
