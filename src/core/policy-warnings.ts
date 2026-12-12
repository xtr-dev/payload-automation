import type { Payload } from 'payload'

import jsonata from 'jsonata'

import { stepInputExpression } from './expression-engine.js'
import { type EntityKind, findRemovedField, type PolicyPlans } from './field-policy.js'

/**
 * Notices expressions that read a field the field policy removes.
 *
 * Such an expression does not fail: the field is simply absent, so
 * `{{trigger.doc.accessToken}}` quietly yields nothing. To make that mistake
 * visible, the property paths an expression starts from `trigger` or `steps`
 * are compared with the compiled policy. Only the expression text and the
 * plans are looked at, never a document, and every workflow step is checked
 * once per process, so a run pays one set lookup per step.
 *
 * The check is a best effort. It follows plain paths
 * (`steps.read.output.doc.order.accessToken`, with or without filters such
 * as `docs[0]`); a field reached through a variable, a wildcard or a
 * function is not noticed.
 */

/** Longest lists kept before they are reset, so a long-running process cannot grow them without bound. */
const MAX_REMEMBERED = 5000

// Property paths per expression text. Parsing is the expensive part, and the
// same expressions come back on every run.
const pathsByExpression = new Map<string, string[][]>()

/**
 * The property paths in `expression` that start at `trigger` or `steps`,
 * each as its leading run of plain names: `trigger.doc.items[0].sku` gives
 * `['trigger', 'doc', 'items', 'sku']`. An expression that does not parse
 * has no paths; evaluating it reports the error.
 *
 * @internal Exported for the tests; no other module imports it.
 */
export const extractPaths = (expression: string): string[][] => {
  const known = pathsByExpression.get(expression)
  if (known) {
    return known
  }
  const paths: string[][] = []
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item)
      }
      return
    }
    if (node === null || typeof node !== 'object') {
      return
    }
    const { type, steps } = node as { steps?: unknown; type?: unknown }
    if (type === 'path' && Array.isArray(steps)) {
      const names: string[] = []
      for (const step of steps as Array<{ type?: unknown; value?: unknown }>) {
        if (step?.type !== 'name' || typeof step.value !== 'string') {
          break
        }
        names.push(step.value)
      }
      if (names[0] === 'trigger' || names[0] === 'steps') {
        paths.push(names)
      }
    }
    // Filters, function arguments and object constructors hold further paths.
    for (const child of Object.values(node)) {
      if (child !== null && typeof child === 'object') {
        visit(child)
      }
    }
  }
  try {
    visit(jsonata(expression).ast())
  } catch {
    // Not a valid expression: nothing to check.
  }
  if (pathsByExpression.size >= MAX_REMEMBERED) {
    pathsByExpression.clear()
  }
  pathsByExpression.set(expression, paths)
  return paths
}

/**
 * The expressions in a step's input config: every string that the engine
 * evaluates (see `stepInputExpression`), at any depth.
 */
export const collectExpressions = (config: unknown, found: string[] = []): string[] => {
  if (typeof config === 'string') {
    const expression = stepInputExpression(config)
    if (expression !== undefined) {
      found.push(expression)
    }
  } else if (Array.isArray(config)) {
    for (const item of config) {
      collectExpressions(item, found)
    }
  } else if (config !== null && typeof config === 'object') {
    for (const value of Object.values(config)) {
      collectExpressions(value, found)
    }
  }
  return found
}

/** Keys of a hook trigger that hold a document of the trigger's collection or global. */
const TRIGGER_DOCUMENT_KEYS = new Set(['data', 'doc', 'originalDoc', 'previousDoc'])

export interface RemovedPathWarning {
  message: string
  path: string
}

/**
 * What a check needs to know about the run: which collection or global the
 * trigger's documents belong to, which collection each finished step read
 * from or wrote to (its `collectionSlug` input), and the plans that apply to
 * the trigger and to step outputs.
 */
export interface PathCheckContext {
  outputPlans: PolicyPlans | undefined
  stepCollection: (slug: string) => string | undefined
  triggerEntity?: { kind: EntityKind; slug: string }
  triggerPlans: PolicyPlans | undefined
}

/** The paths in `expressions` that read a field the policy removes, each once. */
export const findRemovedPaths = (expressions: string[], context: PathCheckContext): RemovedPathWarning[] => {
  const warnings = new Map<string, RemovedPathWarning>()
  for (const expression of expressions) {
    for (const path of extractPaths(expression)) {
      let found: ReturnType<typeof findRemovedField>
      if (path[0] === 'trigger') {
        if (!context.triggerEntity || !TRIGGER_DOCUMENT_KEYS.has(path[1])) {
          continue
        }
        const { kind, slug } = context.triggerEntity
        found = findRemovedField(context.triggerPlans, kind, slug, path.slice(2))
      } else {
        // steps.<slug>.output.doc… or steps.<slug>.output.docs…
        if (path[2] !== 'output' || (path[3] !== 'doc' && path[3] !== 'docs')) {
          continue
        }
        const collection = context.stepCollection(path[1])
        if (collection === undefined) {
          continue
        }
        found = findRemovedField(context.outputPlans, 'collection', collection, path.slice(4))
      }
      if (!found) {
        continue
      }
      const text = path.join('.')
      if (warnings.has(text)) {
        continue
      }
      const reason = found.notAllowed
        ? `"${found.field}" is not on the allowlist of ${found.kind} "${found.slug}"`
        : `"${found.field}" of ${found.kind} "${found.slug}" is denied or hidden`
      warnings.set(text, {
        message: `reads "${text}", which the field policy removes (${reason}), so it gets no value`,
        path: text,
      })
    }
  }
  return [...warnings.values()]
}

// What has been checked and reported, per Payload instance. Module scope is
// enough: another copy of the plugin would at worst repeat a warning.
const remembered = new WeakMap<Payload, { checked: Set<string>; warned: Set<string> }>()

const remember = (payload: Payload) => {
  let sets = remembered.get(payload)
  if (!sets) {
    sets = { checked: new Set(), warned: new Set() }
    remembered.set(payload, sets)
  }
  return sets
}

/**
 * Whether `key` (a workflow version, a place in it and the kind of trigger)
 * still has to be checked. Returns true once per key.
 */
export const shouldCheck = (payload: Payload, key: string): boolean => {
  const { checked } = remember(payload)
  if (checked.has(key)) {
    return false
  }
  if (checked.size >= MAX_REMEMBERED) {
    checked.clear()
  }
  checked.add(key)
  return true
}

/** Whether the warning for `path` in workflow `workflowId` is still to be given. Returns true once. */
export const shouldWarn = (payload: Payload, workflowId: number | string, path: string): boolean => {
  const { warned } = remember(payload)
  const key = `${String(workflowId)}:${path}`
  if (warned.has(key)) {
    return false
  }
  if (warned.size >= MAX_REMEMBERED) {
    warned.clear()
  }
  warned.add(key)
  return true
}
