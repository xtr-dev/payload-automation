import type { Field, Payload, PayloadRequest } from 'payload'

import {
  applyTriggerPolicy,
  compilePolicyPlans,
  type NormalizedFieldPolicy,
  resolveBlocks,
  type RowVisibility
} from './field-policy.js'
import { getSharedState } from './shared-state.js'

/**
 * Whose access a workflow's steps act with (the `runAs` field of a workflow).
 *
 * - `system`: full access, the Local API's default (`overrideAccess: true`).
 * - `author`: the access of the user who last saved the workflow.
 * - `trigger-user`: the access of the user whose request fired the trigger;
 *   public access when nobody was logged in.
 *
 * Under `author` and `trigger-user` the plugin never decides itself what a
 * user may do: built-in document steps call the Local API with
 * `overrideAccess: false` and the user, so the host's collection access,
 * field access and query constraints give the answer, as they would for a
 * request by that user.
 */
export type RunAsMode = 'author' | 'system' | 'trigger-user'

export const RUN_AS_MODES: readonly RunAsMode[] = ['author', 'trigger-user', 'system']

/**
 * Trigger types that fire without a request by a user. A workflow with such
 * a trigger cannot run as the trigger user, because there never is one.
 */
export const USERLESS_TRIGGER_TYPES: readonly string[] = ['scheduled', 'webhook']

/** A user as stored on a workflow or a run: the auth collection and the id. */
export type RunAsUserRef = { relationTo: string; value: number | string }

type RequestUser = NonNullable<PayloadRequest['user']>

/** Who one run acts as, decided when the run starts. */
export interface ResolvedRunAs {
  /**
   * Set when the user the mode calls for cannot be used: the workflow has no
   * author, or the account no longer exists. The run is recorded as failed
   * with this message and no step runs.
   */
  error?: string
  mode: RunAsMode
  /** The user stored on the run. Absent under `system` and for an anonymous trigger. */
  ref?: RunAsUserRef
  /** The user document, loaded when the run starts. Null under `system` and without a user. */
  user: null | RequestUser
}

/**
 * The mode stored on a workflow or run. A missing value means `system`:
 * workflows saved before the setting existed ran with full access, and keep
 * doing so until somebody changes them.
 */
export const normalizeRunAsMode = (value: unknown): RunAsMode =>
  value === 'author' || value === 'trigger-user' ? value : 'system'

/**
 * Reads a stored user reference, `{ relationTo, value }`. On a workflow it
 * is a relationship to several collections, where `value` is the id, or the
 * user document when the relationship was populated. On a run it is a pair
 * of text fields of the same shape, empty when the run had no user.
 */
export const toRunAsUserRef = (value: unknown): RunAsUserRef | undefined => {
  if (value === null || typeof value !== 'object') {
    return undefined
  }
  const { relationTo, value: target } = value as { relationTo?: unknown; value?: unknown }
  if (typeof relationTo !== 'string' || !relationTo) {
    return undefined
  }
  const id = target !== null && typeof target === 'object' ? (target as { id?: unknown }).id : target
  return (typeof id === 'string' && id !== '') || typeof id === 'number' ? { relationTo, value: id } : undefined
}

/** A user reference as stored on a run (see `createRunRunAsFields`). */
export const toStoredRunUser = (ref: RunAsUserRef | undefined): { relationTo: null | string; value: null | string } =>
  ref ? { relationTo: ref.relationTo, value: String(ref.value) } : { relationTo: null, value: null }

/** The reference to the user of a request, or undefined without one. */
export const userRefOf = (payload: Payload, user: PayloadRequest['user'] | undefined): RunAsUserRef | undefined => {
  if (!user || (typeof user.id !== 'string' && typeof user.id !== 'number')) {
    return undefined
  }
  return { relationTo: user.collection ?? payload.config.admin.user, value: user.id }
}

const describeRef = (ref: RunAsUserRef | undefined): string =>
  ref ? `${ref.relationTo}:${ref.value}` : 'nobody'

/** Describes who a run acts as, for error messages and logs. */
export const describeRunAs = (runAs: Pick<ResolvedRunAs, 'mode' | 'ref'>): string => {
  switch (runAs.mode) {
    case 'author':
      return `its author (${describeRef(runAs.ref)})`
    case 'trigger-user':
      return runAs.ref
        ? `the user who triggered it (${describeRef(runAs.ref)})`
        : 'the user who triggered it (nobody was logged in, so public access applies)'
    default:
      return 'system'
  }
}

/**
 * Request context key set on the plugin's own reads (loading the run-as
 * user, checking which documents a user may read). The trigger hooks return
 * at once for such a request, so a workflow listening to `afterRead` of the
 * users collection is not started by the plugin looking up a user, which
 * would start it again, without end.
 */
export const INTERNAL_READ_CONTEXT_KEY = 'automationInternalRead'

/**
 * Returns a view of `req` with its own values for the keys of `own`. Reads
 * and writes of those keys stay on the view; everything else goes to `req`,
 * so the view shares its transaction and its Payload instance.
 *
 * The Local API writes to the request it is given: `user` (when one is
 * passed), `context`, `query.depth` and the data loader. Handing it the
 * request that fired a trigger would therefore turn the rest of that request
 * into one by the run-as user. A data loader is bound to the request it was
 * created for and caches by document, not by user, so a view with another
 * user needs its own (`payloadDataLoader: undefined` makes the Local API
 * create one).
 */
export const isolateRequest = (req: PayloadRequest, own: Record<string, unknown>): PayloadRequest => {
  const delegate: Record<string | symbol, unknown> = { ...own }
  const keys = new Set<string | symbol>(Object.keys(own))
  return new Proxy(req, {
    deleteProperty: (target, key) => Reflect.deleteProperty(keys.has(key) ? delegate : target, key),
    get: (target, key) => {
      if (keys.has(key)) {
        return delegate[key]
      }
      const value = Reflect.get(target, key, target) as unknown
      // A REST request is a `Request` object, whose methods read private
      // fields and so only work when called on the object itself.
      return typeof value === 'function' && typeof Request !== 'undefined' && target instanceof Request
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value
    },
    has: (target, key) => keys.has(key) || Reflect.has(target, key),
    set: (target, key, value) => {
      if (keys.has(key)) {
        delegate[key] = value
        return true
      }
      return Reflect.set(target, key, value, target)
    }
  })
}

/** A view of `req` for the plugin's own reads, which never start workflows. */
const internalRequest = (req: PayloadRequest, user: null | RequestUser): PayloadRequest =>
  isolateRequest(req, {
    context: { ...(req.context ?? {}), [INTERNAL_READ_CONTEXT_KEY]: true },
    payloadDataLoader: undefined,
    query: { ...(req.query ?? {}) },
    user
  })

/**
 * Loads the user of `ref` as a request would carry it: the document without
 * hidden fields, plus the slug of its auth collection. Returns null when the
 * collection is not an auth collection (any more) or the user is gone.
 *
 * The user is always read from the database when a run starts, also for a
 * trigger whose request already carries one: a queued or retried run starts
 * long after that request, and what a user may do must be decided on the
 * account as it is now, not on a copy.
 */
export const loadRunAsUser = async (
  payload: Payload,
  ref: RunAsUserRef,
  req: PayloadRequest
): Promise<null | RequestUser> => {
  const collection = payload.collections[ref.relationTo]?.config
  if (!collection?.auth) {
    return null
  }
  const user = await payload.findByID({
    id: ref.value,
    collection: ref.relationTo,
    depth: collection.auth.depth ?? 0,
    disableErrors: true,
    overrideAccess: true,
    req: internalRequest(req, null)
  })
  return user ? ({ ...user, collection: ref.relationTo } as RequestUser) : null
}

/**
 * Decides who a run of `workflow` acts as and loads that user.
 *
 * `storedRun` is given when the run does not start from the request that
 * fired its trigger: a queued run picked up by a job runner, or a retry. The
 * trigger user is then the one recorded on that run, never the user of the
 * job runner's or the retrying request. A run that was not recorded as
 * `trigger-user` has no trigger user on record, and runs with public access.
 */
export const resolveRunAs = async (
  payload: Payload,
  workflow: { name?: unknown; runAs?: unknown; runAsAuthor?: unknown },
  req: PayloadRequest,
  storedRun?: { runAs?: unknown; runAsUser?: unknown }
): Promise<ResolvedRunAs> => {
  const mode = normalizeRunAsMode(workflow.runAs)
  if (mode === 'system') {
    return { mode, user: null }
  }
  const name = typeof workflow.name === 'string' ? `"${workflow.name}"` : 'This workflow'

  let ref: RunAsUserRef | undefined
  if (mode === 'author') {
    ref = toRunAsUserRef(workflow.runAsAuthor)
    if (!ref) {
      return {
        error: `${name} runs as its author, but has no author on record. Save the workflow as the user it should run as, or change its "Run as" setting.`,
        mode,
        user: null
      }
    }
  } else if (storedRun) {
    ref = normalizeRunAsMode(storedRun.runAs) === 'trigger-user' ? toRunAsUserRef(storedRun.runAsUser) : undefined
  } else {
    ref = userRefOf(payload, req?.user)
  }
  if (!ref) {
    // Only reached for the trigger user: nobody was logged in.
    return { mode, user: null }
  }

  let user: null | RequestUser
  try {
    user = await loadRunAsUser(payload, ref, req)
  } catch (error) {
    return {
      error: `${name} runs as ${describeRunAs({ mode, ref })}, but that user could not be loaded: ${error instanceof Error ? error.message : 'unknown error'}`,
      mode,
      ref,
      user: null
    }
  }
  if (!user) {
    return {
      error: `${name} runs as ${describeRunAs({ mode, ref })}, but that account no longer exists.${
        mode === 'author' ? ' Save the workflow as the user it should run as, or change its "Run as" setting.' : ''
      }`,
      mode,
      ref,
      user: null
    }
  }
  return { mode, ref, user }
}

/**
 * What a step's task handler needs to act as the run's user.
 */
export interface StepRunAs {
  /**
   * Options for a Local API call made on behalf of the workflow. Spread them
   * into every call instead of passing `req` yourself:
   * `req.payload.find({ collection: 'orders', ...getRunAs(req).access })`.
   *
   * Under `system` this is `{ overrideAccess: true }` with the step's own
   * request. Under `author` and `trigger-user` it is `overrideAccess: false`,
   * the user, and a request that carries that user, so collection access,
   * field access and query constraints apply, also to populated documents.
   */
  access: { overrideAccess: boolean; req: PayloadRequest; user: null | RequestUser }
  mode: RunAsMode
  /** The user the run acts as. Null under `system`, and when nobody triggered the run. */
  user: null | RequestUser
}

// By the request a step's handler receives. Shared between all copies of the
// plugin in the process: the handler was wrapped by the copy that built the
// config, while a custom step may import `getRunAs` from another copy.
const runAsByRequest = getSharedState('stepRunAs', () => new WeakMap<object, StepRunAs>())

/**
 * Returns the request a step's handler is called with, and registers who the
 * step acts as under it (see {@link getRunAs}).
 *
 * Under `system` the handler gets the job's request unchanged, as before the
 * setting existed. Otherwise it gets a view of that request whose `user` is
 * the run-as user (null for nobody), so a handler that reads `req.user`, or
 * passes `req` on with `overrideAccess: false`, acts as that user and not as
 * whoever happened to fire the trigger.
 */
export const bindStepRunAs = (
  req: PayloadRequest,
  runAs: Pick<ResolvedRunAs, 'mode' | 'user'> | undefined
): PayloadRequest => {
  if (!runAs || runAs.mode === 'system') {
    return req
  }
  const stepReq = isolateRequest(req, {
    payloadDataLoader: undefined,
    query: { ...(req.query ?? {}) },
    user: runAs.user
  })
  runAsByRequest.set(stepReq, {
    access: { overrideAccess: false, req: stepReq, user: runAs.user },
    mode: runAs.mode,
    user: runAs.user
  })
  return stepReq
}

/**
 * For step task handlers: who the workflow run acts as, and the options to
 * pass to the Local API so a call honours it.
 *
 * `req` must be the request the handler was called with. A handler that
 * calls the Local API without these options acts with full access, whatever
 * the workflow's "Run as" setting: the plugin cannot see into a handler.
 *
 * For a task that runs outside a workflow (queued as an ordinary Payload
 * job), and for a workflow that runs as `system`, the result is
 * `mode: 'system'` with `access: { overrideAccess: true, req, user: req.user }`,
 * which is what a Local API call does by default.
 *
 * @example
 * ```typescript
 * handler: async ({ input, req }) => {
 *   const { access } = getRunAs(req)
 *   const { docs } = await req.payload.find({ collection: 'orders', where: input.where, ...access })
 *   return { output: { docs }, state: 'succeeded' }
 * }
 * ```
 */
export const getRunAs = (req: PayloadRequest): StepRunAs =>
  runAsByRequest.get(req) ?? {
    access: { overrideAccess: true, req, user: req.user ?? null },
    mode: 'system',
    user: null
  }

/**
 * The error message of a failed document step. When the run acts as a user
 * and Payload refused the operation, the message names the mode and the
 * user, because "You are not allowed to perform this action" alone does not
 * tell the reader of a run that the workflow's "Run as" setting is why.
 */
export const describeStepError = (
  error: unknown,
  req: PayloadRequest,
  action: 'create' | 'delete' | 'read' | 'update',
  collection: string,
  fallback: string
): string => {
  const message = error instanceof Error ? error.message : fallback
  const runAs = getRunAs(req)
  if (runAs.mode === 'system') {
    return message
  }
  const who = describeRunAs({ mode: runAs.mode, ref: userRefOf(req.payload, runAs.user) })
  const status = (error as { status?: unknown } | null)?.status
  if (status === 403 || (error as { name?: unknown } | null)?.name === 'Forbidden') {
    return `Access denied: the workflow runs as ${who}, who may not ${action} documents in "${collection}". (${message})`
  }
  if (status === 404) {
    return `${message} The workflow runs as ${who}; a document that user may not ${action === 'create' ? 'read' : action} is reported as not found.`
  }
  return message
}

/**
 * Collections whose documents can appear inside a document of `fields`,
 * through relationship, upload and join fields. Returns `'all'` when a rich
 * text field is found, which can embed documents of any collection.
 */
const relationTargets = (fields: Field[], payload: Payload, found: Set<string>): 'all' | Set<string> => {
  for (const field of fields) {
    if (field.type === 'richText') {
      return 'all'
    }
    if (field.type === 'relationship' || field.type === 'upload') {
      for (const slug of [field.relationTo].flat()) {
        found.add(slug)
      }
    }
    if (field.type === 'join') {
      for (const slug of [field.collection].flat()) {
        found.add(slug)
      }
    }
    const nested: Field[][] = []
    if (field.type === 'tabs') {
      nested.push(...field.tabs.map((tab) => tab.fields))
    } else if (field.type === 'blocks') {
      nested.push(...resolveBlocks(field as never, payload.config).map((block) => block.fields))
    } else if ('fields' in field && Array.isArray(field.fields)) {
      nested.push(field.fields)
    }
    for (const list of nested) {
      if (relationTargets(list, payload, found) === 'all') {
        return 'all'
      }
    }
  }
  return found
}

/** Every collection reachable from the `start` collections through populated documents. */
const reachableCollections = (payload: Payload, start: Iterable<string>, startFields: Field[][]): Set<string> => {
  const all = (): Set<string> => new Set(payload.config.collections.map((collection) => collection.slug))
  const reached = new Set<string>()
  const queue: string[] = []
  const add = (slugs: Iterable<string>): void => {
    for (const slug of slugs) {
      if (!reached.has(slug) && payload.collections[slug]) {
        reached.add(slug)
        queue.push(slug)
      }
    }
  }
  for (const fields of startFields) {
    const targets = relationTargets(fields, payload, new Set())
    if (targets === 'all') {
      return all()
    }
    add(targets)
  }
  add(start)
  for (let slug = queue.shift(); slug !== undefined; slug = queue.shift()) {
    const targets = relationTargets(payload.collections[slug].config.fields, payload, new Set())
    if (targets === 'all') {
      return all()
    }
    add(targets)
  }
  return reached
}

/**
 * Paths of the fields whose `access.read` refuses the user of `req`.
 *
 * The functions are called without a document, the way Payload calls them
 * to work out what the admin panel may show. A function that only allows a
 * field on certain documents therefore usually refuses, and one that throws
 * without a document counts as a refusal: when in doubt the field is left
 * out. A document step, which reads through the Local API, gets the exact
 * answer per document.
 */
const collectDeniedFieldPaths = async (
  fields: Field[],
  prefix: string,
  req: PayloadRequest,
  payload: Payload,
  found: string[]
): Promise<string[]> => {
  for (const field of fields) {
    if (field.type === 'tabs') {
      for (const tab of field.tabs) {
        const tabPrefix = 'name' in tab && tab.name ? `${prefix}${tab.name}.` : prefix
        await collectDeniedFieldPaths(tab.fields, tabPrefix, req, payload, found)
      }
      continue
    }
    const name = 'name' in field && typeof field.name === 'string' ? field.name : undefined
    if (name === undefined) {
      if ('fields' in field && Array.isArray(field.fields)) {
        await collectDeniedFieldPaths(field.fields, prefix, req, payload, found)
      }
      continue
    }
    const read = (field as { access?: { read?: (args: { req: PayloadRequest }) => unknown } }).access?.read
    if (typeof read === 'function') {
      let allowed: unknown
      try {
        allowed = await read({ req })
      } catch {
        allowed = false
      }
      if (!allowed) {
        found.push(`${prefix}${name}`)
        continue
      }
    }
    if ('fields' in field && Array.isArray(field.fields)) {
      await collectDeniedFieldPaths(field.fields, `${prefix}${name}.`, req, payload, found)
    }
    if (field.type === 'blocks') {
      for (const block of resolveBlocks(field as never, payload.config)) {
        await collectDeniedFieldPaths(block.fields, `${prefix}${name}.`, req, payload, found)
      }
    }
  }
  return found
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Returns the trigger context as `user` may see it (`null`: as the public).
 *
 * A hook hands the plugin its documents with every field, whoever made the
 * request. When the run acts as a user, the workflow must not see more of
 * them than that user could read, so before a condition is evaluated or
 * anything is stored:
 *
 * - a collection or global whose read access refuses the user: its
 *   documents keep only `id`, `createdAt`, `updatedAt` and `_status`;
 * - a collection whose read access returns a query constraint: the
 *   documents found in the trigger are looked up with that user's access,
 *   and the ones not returned keep only their `id`. A document that no
 *   longer exists (a delete hook) or is not stored yet cannot be looked up
 *   and is treated the same way;
 * - a field whose read access refuses the user is removed (see
 *   `collectDeniedFieldPaths` for how the function is called).
 *
 * This applies to the trigger's documents, the acting user in the trigger
 * and every document populated inside them. Only collections that can
 * appear in the trigger are evaluated. The cost per run is one call of
 * their read access functions and field read access functions, plus one
 * query per collection with a query constraint. A trigger without
 * documents of a collection (manual, webhook, scheduled) costs nothing.
 */
export const applyUserAccessToTrigger = async (
  payload: Payload,
  req: PayloadRequest,
  user: null | RequestUser,
  trigger: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  if (!isPlainRecord(trigger)) {
    return trigger
  }
  const global = typeof trigger.global === 'string'
    ? payload.config.globals.find((candidate) => candidate.slug === trigger.global)
    : undefined
  const start = new Set<string>()
  if (typeof trigger.collection === 'string') {
    start.add(trigger.collection)
  }
  // The acting user is a document of its auth collection.
  for (const holder of [trigger, trigger.req, isPlainRecord(trigger.args) ? trigger.args.req : undefined]) {
    const actor = isPlainRecord(holder) ? holder.user : undefined
    if (isPlainRecord(actor) && typeof actor.collection === 'string') {
      start.add(actor.collection)
    }
  }
  if (start.size === 0 && !global) {
    return trigger
  }

  const accessReq = internalRequest(req, user)
  const policy: NormalizedFieldPolicy = {
    collections: new Map(),
    globals: new Map(),
    hiddenFields: false,
    hideFromExpressions: false,
    rowChecked: new Set()
  }
  const evaluate = async (read: unknown): Promise<unknown> => {
    if (typeof read !== 'function') {
      return true
    }
    try {
      return await (read as (args: { req: PayloadRequest }) => unknown)({ req: accessReq })
    } catch {
      return false
    }
  }

  for (const slug of reachableCollections(payload, start, global ? [global.fields] : [])) {
    const collection = payload.collections[slug].config
    const result = await evaluate(collection.access?.read)
    if (!result) {
      policy.collections.set(slug, { mode: 'allow', paths: [] })
      continue
    }
    if (typeof result === 'object') {
      policy.rowChecked!.add(slug)
    }
    const denied = await collectDeniedFieldPaths(collection.fields, '', accessReq, payload, [])
    if (denied.length > 0) {
      policy.collections.set(slug, { mode: 'deny', paths: denied })
    }
  }
  if (global) {
    // A constraint cannot be checked against a hook's document, so anything
    // but a plain yes hides the global.
    if ((await evaluate(global.access?.read)) !== true) {
      policy.globals.set(global.slug, { mode: 'allow', paths: [] })
    } else {
      const denied = await collectDeniedFieldPaths(global.fields, '', accessReq, payload, [])
      if (denied.length > 0) {
        policy.globals.set(global.slug, { mode: 'deny', paths: denied })
      }
    }
  }
  if (policy.collections.size === 0 && policy.globals.size === 0 && policy.rowChecked!.size === 0) {
    return trigger
  }

  const plans = compilePolicyPlans(payload.config, policy, 'stored')
  let rows: RowVisibility | undefined
  if (policy.rowChecked!.size > 0) {
    // First pass: collect the ids of the documents that need a lookup.
    const found = new Map<string, Map<string, number | string>>()
    applyTriggerPolicy(plans, trigger, undefined, { collections: policy.rowChecked!, found })
    const visible = new Set<string>()
    for (const [slug, ids] of found) {
      try {
        const { docs } = await payload.find({
          collection: slug,
          depth: 0,
          limit: ids.size,
          overrideAccess: false,
          pagination: false,
          req: accessReq,
          select: {},
          user,
          where: { id: { in: [...ids.values()] } }
        })
        for (const doc of docs) {
          visible.add(`${slug}:${String(doc.id)}`)
        }
      } catch (error) {
        // Without an answer the documents stay hidden.
        payload.logger.warn(
          { collection: slug, error: error instanceof Error ? error.message : 'Unknown error' },
          'Could not check which documents the run-as user may read; hiding them from the workflow'
        )
      }
    }
    rows = { collections: policy.rowChecked!, visible }
  }
  return applyTriggerPolicy(plans, trigger, undefined, rows)
}
