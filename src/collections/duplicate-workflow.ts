import type {
  CollectionBeforeChangeHook,
  CollectionBeforeOperationHook,
  CollectionSlug,
  PayloadRequest,
} from 'payload'

import { randomInt } from 'node:crypto'
import { APIError } from 'payload'

/**
 * Where on the request's context the workflows collection notes that the
 * create operation under way is a duplicate, and whether it applies access
 * control. Payload's duplicate is a create that starts from the stored
 * document; collection hooks are told `operation: 'create'` for both, and
 * only `beforeOperation` sees the arguments that tell them apart.
 */
const DUPLICATE_CONTEXT_KEY = 'automationWorkflowDuplicate'

/**
 * Set on the request's context around a write of a trigger document that
 * may leave a webhook trigger without a secret: the copy of a webhook
 * trigger (a secret is never copied) and the plugin's own usage-count
 * writes, which must not fail on a trigger that is waiting for its secret.
 * A request from outside cannot set it: the context only exists on the
 * server.
 */
export const WEBHOOK_SECRET_OPTIONAL_CONTEXT_KEY = 'automationWebhookSecretOptional'

/** What a copy's name gets appended, so a list does not show two identical titles. */
const COPY_SUFFIX = ' (copy)'

type Id = number | string
type Doc = Record<string, unknown>

interface DuplicateNote {
  /** True when the duplicate runs without access control (the Local API's default). */
  trusted: boolean
}

/** The name of a copy: the original's followed by " (copy)". */
export const copyName = (name: unknown): string | undefined =>
  typeof name === 'string' && name.trim() !== '' ? `${name}${COPY_SUFFIX}` : undefined

const COPY_TOKEN_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

/**
 * Six random characters (a-z, 0-9) for a value that has to differ from the
 * original's (a workflow's slug, a webhook path), so the same document can be
 * duplicated more than once. They come from the system's random source: the
 * path of a copied webhook trigger is part of the URL a caller has to know,
 * and it should not be derivable from the paths of other copies.
 */
export const copyToken = (): string =>
  Array.from({ length: 6 }, () => COPY_TOKEN_ALPHABET[randomInt(COPY_TOKEN_ALPHABET.length)]).join('')

/**
 * Runs `write` with a flag on the request's context, and puts the context
 * back as it was afterwards. The hooks of the operation `write` starts read
 * the flag from the same request.
 */
export const withContextFlag = async <T>(req: PayloadRequest, key: string, write: () => Promise<T>): Promise<T> => {
  const context = (req.context ??= {})
  const had = Object.prototype.hasOwnProperty.call(context, key)
  const previous = context[key]
  context[key] = true
  try {
    return await write()
  } finally {
    if (had) {
      context[key] = previous
    } else {
      delete context[key]
    }
  }
}

const idOf = (value: unknown): Id | undefined => {
  const id = value !== null && typeof value === 'object' ? (value as { id?: unknown }).id : value
  return typeof id === 'string' || typeof id === 'number' ? id : undefined
}

const stepIdsOf = (steps: unknown): Id[] =>
  (Array.isArray(steps) ? steps : [])
    .map((row) => idOf((row as { step?: unknown } | null)?.step))
    .filter((id): id is Id => id !== undefined)

const triggerIdsOf = (triggers: unknown): Id[] =>
  (Array.isArray(triggers) ? triggers : []).map(idOf).filter((id): id is Id => id !== undefined)

const statusOf = (error: unknown): number | undefined =>
  error !== null && typeof error === 'object' ? (error as { status?: number }).status : undefined

/**
 * `beforeOperation` hook of the workflows collection: notes on the request
 * that a duplicate is under way. Every other create clears the note, so one
 * left behind by a duplicate that failed before it was read cannot turn a
 * later create on the same request into a copy.
 */
export const noteWorkflowDuplicate: CollectionBeforeOperationHook = ({ args, operation, overrideAccess, req }) => {
  if (operation !== 'create') {
    return
  }
  const createArgs = args as { duplicateFromID?: unknown; overrideAccess?: boolean } | undefined
  const context = (req.context ??= {})
  if (createArgs?.duplicateFromID === undefined || createArgs.duplicateFromID === null) {
    delete context[DUPLICATE_CONTEXT_KEY]
    return
  }
  // Older Payload versions pass `overrideAccess` only inside `args`.
  const note: DuplicateNote = { trusted: (overrideAccess ?? createArgs.overrideAccess) === true }
  context[DUPLICATE_CONTEXT_KEY] = note
}

/**
 * `beforeChange` hook of the workflows collection: gives a duplicate its own
 * step and trigger documents.
 *
 * A workflow is only its own document on the surface. What it does is in the
 * step documents it references, and when it runs is in its trigger
 * documents. A copy that kept the original's references could not be edited
 * when the original is read-only (those documents are locked), and would run
 * next to the original on every event. So each step and trigger document the
 * copy takes over from the original is copied too, and the copy references
 * the copies.
 *
 * What a copied document gets:
 * - a name with " (copy)" appended;
 * - a webhook trigger: a path of its own and no secret. The secret is stored
 *   as a hash and cannot be read back, and a copy that shared it would fire
 *   together with the original. The webhook endpoint refuses a trigger
 *   without a secret, so the copy cannot fire until somebody sets one;
 * - a scheduled trigger: `lastFiredAt` starts at the time of the copy, as
 *   for any new schedule;
 * - `usageCount` of its own, counted by the workflow's `afterChange` hook.
 *
 * Step slugs, dependencies, conditions and `inputOverrides` live on the
 * workflow and are copied by Payload as they are, so every expression that
 * names a step by its slug resolves in the copy. Expressions can also name a
 * step by its display name, which is the step document's name unless the
 * workflow step overrides it. Because the copied step document is renamed,
 * a workflow step without an override gets the original name as its
 * `stepName`, which keeps those expressions, and the names in the run
 * history, as they were.
 *
 * The copies are made on behalf of whoever duplicates:
 * - With access control (admin panel, REST, GraphQL, the Local API with
 *   `overrideAccess: false`) the user must be allowed to read each original
 *   and to create steps and triggers. Otherwise the duplicate is refused
 *   with a 403 before anything is written. Making the copies regardless
 *   would hand out documents the user could not have made by hand, and a
 *   copy of a document the user may not read would disclose its
 *   configuration. The originals are read with the user's access, so a
 *   field the user may not read is not copied, and each copy is created
 *   with the user's access, so every rule for a step or trigger made by
 *   hand applies to it.
 * - Trusted code (the Local API's default) copies without those checks.
 *
 * Every call passes `req`, so the copies are written in the transaction of
 * the duplicate and disappear with it when a later part of it fails. The
 * hook comes last among the collection's `beforeChange` hooks, after their
 * validation, to keep the window small on a database without transactions,
 * where a failure after this point leaves the copies behind, unused.
 *
 * Only references the copy has in common with the original are replaced. A
 * duplicate request that names steps or triggers itself (`data` of
 * `payload.duplicate`) gets exactly those, as a create would.
 */
export const copyStepsAndTriggersOfDuplicate: CollectionBeforeChangeHook = async ({ data, operation, originalDoc, req }) => {
  const note = req.context?.[DUPLICATE_CONTEXT_KEY] as DuplicateNote | undefined
  if (operation !== 'create' || !note) {
    return data
  }
  delete req.context[DUPLICATE_CONTEXT_KEY]

  const original = (originalDoc ?? {}) as Doc
  const originalSteps = new Set(stepIdsOf(original.steps).map(String))
  const originalTriggers = new Set(triggerIdsOf(original.triggers).map(String))
  const stepIds = [...new Set(stepIdsOf(data.steps).map(String))].filter((id) => originalSteps.has(id))
  const triggerIds = [...new Set(triggerIdsOf(data.triggers).map(String))].filter((id) => originalTriggers.has(id))

  const { payload } = req
  const enforce = !note.trusted

  if (enforce) {
    // Asked before anything is written, so that a refusal leaves nothing
    // behind on a database without transactions either.
    const needs: Array<[CollectionSlug, string, number]> = [
      ['automation-steps', 'steps', stepIds.length],
      ['automation-triggers', 'triggers', triggerIds.length],
    ]
    for (const [slug, plural, count] of needs) {
      if (count === 0) {
        continue
      }
      const create = payload.collections[slug]?.config.access?.create
      if (create && !(await create({ req }))) {
        throw new APIError(
          `Duplicating this workflow copies its ${plural}, and you are not allowed to create ${plural}.`,
          403
        )
      }
    }
  }

  const read = async (collection: CollectionSlug, kind: string, id: string): Promise<Doc> => {
    try {
      return (await payload.findByID({
        id,
        collection,
        depth: 0,
        overrideAccess: !enforce,
        req,
      })) as unknown as Doc
    } catch (error) {
      if (enforce && (statusOf(error) === 403 || statusOf(error) === 404)) {
        throw new APIError(
          `Duplicating this workflow copies its ${kind}s, and you are not allowed to read one of them.`,
          403
        )
      }
      throw error
    }
  }

  const stepCopies = new Map<string, { id: Id; originalName: unknown }>()
  for (const id of stepIds) {
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, usageCount: _usageCount, ...fields } =
      await read('automation-steps', 'step', id)
    const copy = await payload.create({
      collection: 'automation-steps',
      data: { ...fields, name: copyName(fields.name) ?? fields.name } as never,
      depth: 0,
      overrideAccess: !enforce,
      req,
    })
    stepCopies.set(id, { id: copy.id, originalName: fields.name })
  }

  const triggerCopies = new Map<string, Id>()
  for (const id of triggerIds) {
    const {
      id: _id,
      createdAt: _createdAt,
      lastFiredAt: _lastFiredAt,
      target: _target,
      updatedAt: _updatedAt,
      usageCount: _usageCount,
      webhookSecret: _webhookSecret,
      webhookSecretHash: _webhookSecretHash,
      ...fields
    } = await read('automation-triggers', 'trigger', id)
    const copyData: Doc = { ...fields, name: copyName(fields.name) ?? fields.name }
    if (fields.type === 'webhook' && typeof fields.webhookPath === 'string' && fields.webhookPath !== '') {
      copyData.webhookPath = `${fields.webhookPath}-copy-${copyToken()}`
    }
    const copy = await withContextFlag(req, WEBHOOK_SECRET_OPTIONAL_CONTEXT_KEY, () =>
      payload.create({
        collection: 'automation-triggers',
        data: copyData as never,
        depth: 0,
        overrideAccess: !enforce,
        req,
      })
    )
    triggerCopies.set(id, copy.id)
  }

  if (Array.isArray(data.steps)) {
    data.steps = data.steps.map((row: Doc) => {
      const id = idOf(row?.step)
      const copy = id === undefined ? undefined : stepCopies.get(String(id))
      if (!copy) {
        return row
      }
      const hasOwnName = typeof row.stepName === 'string' && row.stepName !== ''
      return {
        ...row,
        step: copy.id,
        ...(hasOwnName || typeof copy.originalName !== 'string' ? {} : { stepName: copy.originalName }),
      }
    })
  }
  if (Array.isArray(data.triggers)) {
    data.triggers = data.triggers.map((trigger: unknown) => {
      const id = idOf(trigger)
      return (id === undefined ? undefined : triggerCopies.get(String(id))) ?? trigger
    })
  }
  return data
}
