import jsonata from 'jsonata'
import { AsyncLocalStorage } from 'node:async_hooks'
import type {Payload} from "payload";

import { readRelationshipId } from '../utils/relationship-id.js'

/**
 * Expression engine using JSONata for safe, sandboxed expression evaluation.
 * Used for both conditions and data transformation in workflows.
 *
 * @example Conditions
 * ```
 * trigger.doc._status = "published"
 * trigger.doc.count > 10 and trigger.doc.enabled
 * $exists(steps.validate.output.error) = false
 * ```
 *
 * @example Data Transformation
 * ```
 * {
 *   "id": trigger.doc.id,
 *   "title": $uppercase(trigger.doc.title),
 *   "tags": trigger.doc.tags[category = "featured"].name
 * }
 * ```
 */

export interface ExpressionContext {
  trigger: Record<string, unknown>
  steps: Record<string, unknown>
  [key: string]: unknown
}

export interface EvaluateOptions {
  /** Timeout in milliseconds (default: 5000) */
  timeout?: number
  debug?: boolean
  logger?: Payload['logger']
}

// Cache compiled expressions for performance
const expressionCache = new Map<string, jsonata.Expression>()
const MAX_CACHE_SIZE = 1000

const DEFAULT_TIMEOUT = 5000

// Depth bound for the timebox below, taken from jsonata's own timeboxing recipe.
// Catches non-tail recursion before it overflows the stack; tail calls are
// trampolined by jsonata and never grow depth, so those fall to the wall clock.
const MAX_DEPTH = 500

interface TimeboxState {
  depth: number
  /** Wall-clock start of the current evaluation, reset by evaluate() per call */
  time: number
  /** Budget in ms for the current evaluation, reset by evaluate() per call */
  timeout: number
}

// Compiled expressions are cached and shared by concurrent callers. Keep the
// mutable deadline/depth state in the async context of each evaluate() call so
// one caller can never re-arm another caller's timebox.
const timeboxStateStorage = new AsyncLocalStorage<TimeboxState>()

/**
 * Interrupt evaluation from inside jsonata. A Promise.race timeout cannot do
 * this: an expression that spins holds the event loop, so the timer callback
 * never runs and the caller hangs instead of getting the documented 5s error.
 * jsonata calls these hooks on every AST node it evaluates, which is the only
 * point where a synchronous runaway can be made to throw.
 */
function timeboxExpression(expr: jsonata.Expression): void {
  const checkRunaway = () => {
    const state = timeboxStateStorage.getStore()
    if (!state) {
      return
    }

    if (state.depth > MAX_DEPTH) {
      throw new Error(
        `Expression evaluation exceeded maximum recursion depth of ${MAX_DEPTH} — check for non-terminating recursion`
      )
    }
    if (Date.now() - state.time > state.timeout) {
      throw new Error(`Expression evaluation timed out after ${state.timeout}ms`)
    }
  }

  // jsonata 2.x looks these hooks up by symbol; assign() passes the key through
  // to the environment unchanged, its string-only type is just too narrow.
  expr.assign(Symbol.for('jsonata.__evaluate_entry') as unknown as string, () => {
    const state = timeboxStateStorage.getStore()
    if (!state) {
      return
    }

    state.depth++
    checkRunaway()
  })
  expr.assign(Symbol.for('jsonata.__evaluate_exit') as unknown as string, () => {
    const state = timeboxStateStorage.getStore()
    if (!state) {
      return
    }

    state.depth--
    checkRunaway()
  })
}

/**
 * `$id(value)`: the ID a Payload relationship or upload value refers to.
 *
 * Payload delivers such a value as an ID or as the populated document,
 * depending on the `depth` of the operation that produced the document, and
 * as `{ relationTo, value }` for a relationship to several collections.
 * `$id` returns the ID for all of them, with the type it has (a number stays
 * a number), and maps over a list, for `hasMany` fields. An empty value
 * (`null`, `''`, or nothing at all) is returned as it is, and a
 * `{ relationTo, value }` without a value gives `null`.
 *
 * Throws for a value that is neither: an object without an `id`, a boolean.
 * Returning nothing instead would hide the mistake until a step acts on an
 * empty ID.
 */
const relationshipIdFunction = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(relationshipIdFunction)
  }
  const result = readRelationshipId(value)
  if (result.kind === 'id') {
    return result.id
  }
  if (result.kind === 'empty') {
    // `{ relationTo, value: null }` refers to nothing: null, not the wrapper.
    return typeof value === 'object' ? null : value
  }
  throw new Error(`$id expects an ID, a document or a relationship value, and got ${result.found}`)
}

/**
 * Compile a JSONata expression with caching
 */
function compileExpression(expression: string): jsonata.Expression {
  let compiled = expressionCache.get(expression)

  if (!compiled) {
    compiled = jsonata(expression)

    // Register custom functions
    registerCustomFunctions(compiled)

    timeboxExpression(compiled)

    // Manage cache size
    if (expressionCache.size >= MAX_CACHE_SIZE) {
      const firstKey = expressionCache.keys().next().value
      if (firstKey) {
        expressionCache.delete(firstKey)
      }
    }

    expressionCache.set(expression, compiled)
  }

  return compiled
}

/**
 * Register custom functions on a JSONata expression
 */
function registerCustomFunctions(expr: jsonata.Expression): void {
  // $env(name) - Get environment variable (only non-sensitive ones)
  expr.registerFunction('env', (name: string) => {
    // Only allow specific prefixes for security
    if (typeof name === 'string' && name.startsWith('PUBLIC_')) {
      return process.env[name]
    }
    return undefined
  }, '<s:s>')

  // $now() - Current ISO timestamp
  expr.registerFunction('now', () => new Date().toISOString(), '<:s>')

  // $timestamp() - Current Unix timestamp in milliseconds
  expr.registerFunction('timestamp', () => Date.now(), '<:n>')

  // $uuid() - Generate a UUID v4
  expr.registerFunction('uuid', () => {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0
      const v = c === 'x' ? r : (r & 0x3) | 0x8
      return v.toString(16)
    })
  }, '<:s>')

  // $default(value, defaultValue) - Return default if value is null/undefined
  expr.registerFunction('default', (value: unknown, defaultValue: unknown) => {
    return value === null || value === undefined ? defaultValue : value
  }, '<xx:x>')

  // $json(value) - Parse JSON string
  expr.registerFunction('json', (value: string) => {
    try {
      return JSON.parse(value)
    } catch {
      return undefined
    }
  }, '<s:x>')

  // $stringify(value) - Convert to JSON string
  expr.registerFunction('stringify', (value: unknown) => {
    try {
      return JSON.stringify(value)
    } catch {
      return undefined
    }
  }, '<x:s>')

  // $keys(object) - Get object keys
  expr.registerFunction('keys', (obj: Record<string, unknown>) => {
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      return Object.keys(obj)
    }
    return []
  }, '<o:a>')

  // $values(object) - Get object values
  expr.registerFunction('values', (obj: Record<string, unknown>) => {
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      return Object.values(obj)
    }
    return []
  }, '<o:a>')

  // $has(object, key) - Check if object has key
  expr.registerFunction('has', (obj: Record<string, unknown>, key: string) => {
    if (obj && typeof obj === 'object') {
      return key in obj
    }
    return false
  }, '<os:b>')

  // $coalesce(values...) - Return first non-null value
  expr.registerFunction('coalesce', (...values: unknown[]) => {
    for (const v of values) {
      if (v !== null && v !== undefined) {
        return v
      }
    }
    return null
  }, '<x+:x>')

  // $id(value) - ID of a relationship value, whichever shape it has. No
  // signature: with one, JSONata rejects the call for a missing value, and
  // an empty relationship has to come through as empty.
  expr.registerFunction('id', relationshipIdFunction)
}

/**
 * Evaluate a JSONata expression against a context
 */
export async function evaluate(
  expression: string,
  context: ExpressionContext,
  options: EvaluateOptions = {}
): Promise<unknown> {
  const { timeout = DEFAULT_TIMEOUT } = options

  const compiled = compileExpression(expression)

  const timeboxState: TimeboxState = {
    depth: 0,
    time: Date.now(),
    timeout,
  }

  // The race only reaches expressions that yield to the event loop (the timebox
  // hooks handle the ones that don't), but it is kept for anything that awaits
  // and never resumes, where no hook ever runs again.
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Expression evaluation timed out after ${timeout}ms`)), timeout)
  })

  try {
    return await Promise.race([
      timeboxStateStorage.run(timeboxState, () => compiled.evaluate(context)),
      timeoutPromise
    ])
  } finally {
    // Without this, every call left a live 5s timer behind: harmless churn in a
    // long-running server, but a short-lived process (CLI, serverless, tests)
    // could not exit until the last one drained.
    clearTimeout(timer)
  }
}

/**
 * Evaluate a condition expression and return a boolean
 */
export async function evaluateCondition(
  expression: string,
  context: ExpressionContext,
  options: EvaluateOptions = {}
): Promise<boolean> {
  try {
    const result = await evaluate(expression, context, options)

    // Convert result to boolean
    if (result === undefined || result === null) {
      return false
    }
    if (typeof result === 'boolean') {
      return result
    }
    if (typeof result === 'number') {
      return result !== 0
    }
    if (typeof result === 'string') {
      return result.length > 0
    }
    if (Array.isArray(result)) {
      return result.length > 0
    }
    return true
  } catch (error) {
    // Log error but return false for failed conditions
    console.warn('Condition evaluation failed:', error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * The JSONata expression in a step input string, or undefined when the
 * string is not an expression and is passed to the step as written.
 *
 * A string is an expression when the whole of it is wrapped in `{{ }}`: it
 * starts with `{{` and, apart from trailing whitespace, ends with `}}`. Text
 * that merely starts with braces (`{{name}}, welcome`) is ordinary text, as
 * is text with an expression somewhere inside it.
 */
export const stepInputExpression = (value: string): string | undefined => {
  if (!value.startsWith('{{')) {
    return undefined
  }
  const trimmed = value.trimEnd()
  if (trimmed.length < 4 || !trimmed.endsWith('}}')) {
    return undefined
  }
  return trimmed.slice(2, -2)
}

/**
 * Thrown when an expression in a step input cannot be evaluated: it does not
 * parse, it fails while it runs, or it exceeds the time limit. `inputPath`
 * says where in the step's input the expression sits (`body.customer.id`).
 *
 * The message names that place and the reason, not the expression itself:
 * the message ends up on the stored run, and an expression can spell out a
 * value (a token joined to a header, say) that the stored input would show
 * as a placeholder.
 */
export class StepInputExpressionError extends Error {
  constructor(public readonly inputPath: string, reason: string) {
    super(`The expression in input "${inputPath}" could not be evaluated: ${reason}`)
    this.name = 'StepInputExpressionError'
  }
}

/** The text of whatever an evaluation threw. JSONata throws plain objects with a `message`, not Errors. */
const reasonOf = (error: unknown): string => {
  const message = (error as { message?: unknown } | null | undefined)?.message
  return typeof message === 'string' && message ? message : String(error)
}

/**
 * Resolve a step input value: a string that is an expression (see
 * `stepInputExpression`) is replaced by what it evaluates to, objects and
 * arrays are resolved value by value, and everything else is returned as it
 * is.
 *
 * Throws a `StepInputExpressionError` when an expression fails. A failed
 * expression used to be handed to the step as its own `{{ }}` text, so the
 * step ran with a value nobody meant (an email sent to `{{trigger.doc.email}}`)
 * and the run was recorded as a success.
 *
 * `path` is where `template` sits in the step's input, for that error.
 */
export async function transform(
  template: unknown,
  context: ExpressionContext,
  options: EvaluateOptions = {},
  path = ''
): Promise<unknown> {
  if (typeof template === 'string') {
    const expression = stepInputExpression(template)
    if (expression === undefined) {
      return template
    }
    try {
      return await evaluate(expression, context, options)
    } catch (error) {
      throw new StepInputExpressionError(path || '(input)', reasonOf(error))
    }
  }

  if (Array.isArray(template)) {
    return Promise.all(template.map((item, index) => transform(item, context, options, `${path}[${index}]`)))
  }

  if (template && typeof template === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(template)) {
      result[key] = await transform(value, context, options, path ? `${path}.${key}` : key)
    }
    return result
  }

  return template
}

/**
 * Resolve a step input configuration using JSONata
 * Handles both simple values and expressions. Throws a
 * `StepInputExpressionError` for the first expression that fails.
 */
export async function resolveStepInput(
  config: Record<string, unknown>,
  context: ExpressionContext,
  options: EvaluateOptions = {}
): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(config)) {
    result[key] = await transform(value, context, options, key)
  }

  return result
}

/**
 * Clear the expression cache
 */
export function clearCache(): void {
  expressionCache.clear()
}

/**
 * Get cache statistics
 */
export function getCacheStats(): { size: number; maxSize: number } {
  return {
    size: expressionCache.size,
    maxSize: MAX_CACHE_SIZE
  }
}
