import type { CollectionBeforeDeleteHook, CollectionBeforeOperationHook, CollectionConfig, Where } from 'payload'

import { APIError } from 'payload'

/**
 * Where on the request's context the guard remembers, per collection,
 * whether the delete operation under way applies access control.
 */
const contextKey = (collectionSlug: string): string => `automationInUseDeleteGuard:${collectionSlug}`

/** How many workflow names a refusal lists before it says "and N more". */
const MAX_LISTED_WORKFLOWS = 5

export interface InUseDeleteGuardOptions {
  /** What the document is called in the refusal: "step" or "trigger". */
  kind: 'step' | 'trigger'
  /** The constraint on `workflows` that matches the workflows using document `id`. */
  usedBy: (id: number | string) => Where
  /**
   * The same constraint on the versions of `workflows`, where every field
   * of the workflow sits under `version.`.
   */
  usedByVersion: (id: number | string) => Where
}

/**
 * Refuses the delete of a trigger or step document that a workflow still
 * uses. Without its step document a workflow cannot start at all (the run
 * fails before it is created, so from a hook only a log line remains), and
 * without its trigger document it silently never fires. The user has to
 * take the document out of the workflow first, which makes the change to
 * that workflow a deliberate one.
 *
 * "Uses" covers two things:
 * - the stored workflow (the published one, or a draft that was never
 *   published) references the document;
 * - the latest version of a workflow is an unpublished draft that
 *   references it. Publishing that draft later would otherwise produce a
 *   workflow with a missing step or trigger. Older versions are history and
 *   do not count: a document that was ever used could never be deleted.
 *
 * The refusal is an error from a hook, not an access rule. An access rule
 * can only answer "no", which the admin panel shows as "You are not allowed
 * to perform this action"; the hook's error says which workflows use the
 * document. In a bulk delete Payload reports the error for that document
 * and carries on with the others.
 *
 * Like access control, the guard only applies to operations that apply
 * access control. Trusted code (`overrideAccess: true`, the Local API's
 * default: the seeder, host scripts) is not held up. A `beforeDelete` hook
 * is not told whether access applies, but `beforeOperation` is, so that
 * hook notes it on the request's context for the `beforeDelete` hooks of
 * the same operation.
 */
export const createInUseDeleteGuard = (
  options: InUseDeleteGuardOptions
): { beforeDelete: CollectionBeforeDeleteHook; beforeOperation: CollectionBeforeOperationHook } => ({
  beforeDelete: async ({ id, collection, req }) => {
    if (req.context?.[contextKey(collection.slug)] !== 'enforce') {
      return
    }
    const names = new Map<string, string>()
    let total = 0
    const add = (workflowId: unknown, name: unknown): void => {
      const key = String(workflowId)
      if (!names.has(key)) {
        names.set(key, String(name ?? workflowId))
      }
    }

    const stored = await req.payload.find({
      collection: 'workflows',
      depth: 0,
      limit: MAX_LISTED_WORKFLOWS,
      req,
      select: { name: true },
      where: options.usedBy(id),
    })
    for (const workflow of stored.docs) {
      add(workflow.id, workflow.name)
    }
    total += stored.totalDocs

    const drafts = await req.payload.findVersions({
      collection: 'workflows',
      depth: 0,
      limit: MAX_LISTED_WORKFLOWS,
      req,
      where: {
        and: [
          { latest: { equals: true } },
          { 'version._status': { equals: 'draft' } },
          options.usedByVersion(id),
        ],
      },
    })
    for (const version of drafts.docs) {
      const parent = (version as { parent?: unknown }).parent
      const parentId = parent !== null && typeof parent === 'object' ? (parent as { id: unknown }).id : parent
      if (!names.has(String(parentId))) {
        total += 1
      }
      add(parentId, (version as { version?: { name?: unknown } }).version?.name)
    }

    if (names.size === 0) {
      return
    }
    const listed = [...names.values()].slice(0, MAX_LISTED_WORKFLOWS).map((name) => `"${name}"`).join(', ')
    const more = total > MAX_LISTED_WORKFLOWS ? ` and ${total - MAX_LISTED_WORKFLOWS} more` : ''
    throw new APIError(
      `This ${options.kind} cannot be deleted: it is used by the workflow${names.size === 1 && !more ? '' : 's'} ${listed}${more}. Remove it from ${names.size === 1 && !more ? 'that workflow' : 'those workflows'} first (also from an unpublished draft).`,
      409
    )
  },
  beforeOperation: ({ args, collection, operation, overrideAccess, req }) => {
    if (operation !== 'delete') {
      return
    }
    // Older Payload versions pass `overrideAccess` only inside `args`.
    const trusted = (overrideAccess ?? (args as { overrideAccess?: boolean } | undefined)?.overrideAccess) === true
    req.context[contextKey(collection.slug)] = trusted ? 'trusted' : 'enforce'
  },
})

/** Adds the hooks of `createInUseDeleteGuard` to a collection's hooks, before any other. */
export const withInUseDeleteGuard = (
  hooks: NonNullable<CollectionConfig['hooks']>,
  options: InUseDeleteGuardOptions
): NonNullable<CollectionConfig['hooks']> => {
  const guard = createInUseDeleteGuard(options)
  return {
    ...hooks,
    beforeDelete: [guard.beforeDelete, ...(hooks.beforeDelete ?? [])],
    beforeOperation: [guard.beforeOperation, ...(hooks.beforeOperation ?? [])],
  }
}
