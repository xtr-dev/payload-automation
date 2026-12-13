import type { Config, Field, FieldHook, PayloadRequest, Where } from 'payload'

import { APIError, ValidationError } from 'payload'

import type { WorkflowsPluginConfig } from '../plugin/config-types.js'

import { fieldErrorLabel } from '../utils/field-label.js'
import {
  normalizeRunAsMode,
  type RunAsMode,
  toRunAsUserRef,
  userRefOf,
  USERLESS_TRIGGER_TYPES
} from '../core/run-as.js'

const RUN_AS_OPTIONS: Array<{ label: string; value: RunAsMode }> = [
  { label: 'Author: the user who last saved this workflow', value: 'author' },
  { label: 'Trigger user: the user whose action fired the trigger', value: 'trigger-user' },
  { label: 'System: full access', value: 'system' },
]

/**
 * Slugs of the collections a run-as user can come from: every auth
 * collection in the config at the time the plugin runs, plus the admin user
 * collection. Payload adds a `users` collection itself when a config has no
 * auth collection at all, which happens after plugins ran, hence the
 * fallback. An auth collection added by a plugin listed after this one is
 * not seen.
 */
export const findUserCollections = (config: Config): string[] => {
  const slugs = new Set<string>()
  for (const collection of config.collections ?? []) {
    if (collection.auth) {
      slugs.add(collection.slug)
    }
  }
  if (config.admin?.user) {
    slugs.add(config.admin.user)
  }
  return slugs.size > 0 ? [...slugs] : ['users']
}

// The label is the `runAs` field's own ("Run As"), as on the validation
// errors Payload raises itself; without it the message names the raw path.
const refuse = (req: PayloadRequest, message: string): never => {
  const collection = req.payload.collections.workflows?.config
  throw new ValidationError({
    collection: 'workflows',
    errors: [{ label: fieldErrorLabel(collection, 'runAs'), message, path: 'runAs' }],
    req,
  })
}

const relationIds = (value: unknown): Array<number | string> =>
  (Array.isArray(value) ? value : [])
    .map((entry) => (entry !== null && typeof entry === 'object' ? (entry as { id?: unknown }).id : entry))
    .filter((id): id is number | string => typeof id === 'string' || typeof id === 'number')

/**
 * The mode a save results in. A new workflow without a value runs as its
 * author when a user saves it; without a user there is no author, and only
 * trusted code can create a workflow that way, so it runs as `system`, as
 * such workflows always did. An update without a value keeps the stored
 * mode, where a missing value means `system`.
 */
const resolveMode = (
  value: unknown,
  operation: string | undefined,
  previous: unknown,
  trusted: boolean,
  req: PayloadRequest
): RunAsMode => {
  if (value === 'author' || value === 'trigger-user' || value === 'system') {
    return value
  }
  if (operation === 'create') {
    return trusted && !req.user ? 'system' : 'author'
  }
  return normalizeRunAsMode(previous)
}

/**
 * Decides and checks a workflow's `runAs` on every save. A field hook rather
 * than a `validate` function or a collection hook, for two reasons: Payload
 * skips field validation when a draft is saved, and only field hooks are
 * told whether access control applies to the operation.
 *
 * That flag (`overrideAccess`) is what separates trusted code from users.
 * Requests through the admin panel, REST and GraphQL always run with access
 * control; a Local API call runs without it unless the caller asks for it.
 * Code that can call the Local API that way can already do anything, so it
 * may also save a workflow that runs as `system`, which is how seeded
 * workflows are written.
 */
const createRunAsHook = (options: WorkflowsPluginConfig): FieldHook => async ({
  data,
  operation,
  originalDoc,
  overrideAccess,
  req,
  value,
}) => {
  const trusted = overrideAccess === true
  const mode = resolveMode(value, operation, originalDoc?.runAs, trusted, req)

  if (mode === 'system' && !trusted) {
    const allowed = options.runAs?.allowSystem ? await options.runAs.allowSystem({ req }) : false
    if (!allowed) {
      // Also refused when the workflow already ran as system and another
      // field is being changed: whoever saves a workflow decides what it
      // does, and a system workflow does it with full access.
      refuse(
        req,
        operation === 'update' && normalizeRunAsMode(originalDoc?.runAs) === 'system'
          ? 'This workflow runs as system (full access), and you are not allowed to save such a workflow. To save your changes, set "Run as" to "Author" or "Trigger user"; the workflow then runs with that user\'s access.'
          : 'You are not allowed to save a workflow that runs as system (full access). Choose "Author" or "Trigger user".'
      )
    }
  }

  if (mode === 'author' && !req.user) {
    // Trusted code may change an author workflow without being a user; the
    // author on record stays. Without one there is nobody to run as.
    if (!trusted || !toRunAsUserRef(originalDoc?.runAsAuthor)) {
      refuse(req, 'A workflow that runs as its author must be saved by a logged-in user (with the Local API: pass `user`).')
    }
  }

  if (mode === 'trigger-user') {
    const ids = relationIds(data?.triggers ?? originalDoc?.triggers)
    if (ids.length > 0) {
      const { docs } = await req.payload.find({
        collection: 'automation-triggers',
        depth: 0,
        limit: ids.length,
        pagination: false,
        req,
        where: { id: { in: ids } },
      })
      const userless = docs.filter((trigger) => USERLESS_TRIGGER_TYPES.includes(trigger.type as string))
      if (userless.length > 0) {
        refuse(
          req,
          `A workflow cannot run as the trigger user with a scheduled or webhook trigger, because nobody is logged in when it fires (${userless
            .map((trigger) => `"${String(trigger.name ?? trigger.id)}"`)
            .join(', ')}). Choose "Author", or remove the trigger.`
        )
      }
    }
  }

  return mode
}

/**
 * Sets a workflow's author to the user who is saving it, whatever the
 * request sent for the field. A workflow that runs as its author therefore
 * runs as the user who last decided what it does: someone who edits another
 * user's workflow cannot make it act with that user's access.
 *
 * A save without a user (trusted code, see `createRunAsHook`) keeps the
 * author on record.
 */
const authorHook: FieldHook = ({ originalDoc, req }) =>
  userRefOf(req.payload, req.user) ?? toRunAsUserRef(originalDoc?.runAsAuthor) ?? null

/**
 * Guards the triggers and steps that workflows share. A workflow is only
 * its own document on the surface: what it does is in the step documents it
 * references, and when it does it in its triggers. Without this guard,
 * anybody who may edit those could change what a workflow of someone else
 * does with that person's access, or what a system workflow does with full
 * access, without ever saving the workflow (which is where the author is
 * reset and the permission for `system` is checked).
 *
 * So an update of a trigger or step is refused when a workflow that uses it
 * - runs as `system` and the user lacks the `runAs.allowSystem` permission, or
 * - runs as its author and the user is not that author.
 * Workflows that run as the trigger user are not guarded: what they do is
 * decided by whoever may edit workflows, in that mode by design.
 *
 * Like the hook on `runAs`, it is a field hook because only those are told
 * whether access control applies; trusted code (the seeder, the usage
 * counters, host scripts) is not held up. It sits on the `name` field only
 * because every trigger and step has one.
 */
export const createSharedDefinitionGuard = (
  options: WorkflowsPluginConfig,
  kind: 'step' | 'trigger',
  usedBy: (id: number | string) => Where
): FieldHook => async ({ operation, originalDoc, overrideAccess, req }) => {
  const id = originalDoc?.id as number | string | undefined
  if (operation !== 'update' || overrideAccess === true || id === undefined) {
    return undefined
  }
  const { docs } = await req.payload.find({
    collection: 'workflows',
    depth: 0,
    pagination: false,
    req,
    where: usedBy(id),
  })
  const me = userRefOf(req.payload, req.user)
  let mayUseSystem: boolean | undefined
  for (const workflow of docs) {
    const mode = normalizeRunAsMode(workflow.runAs)
    if (mode === 'system') {
      mayUseSystem ??= options.runAs?.allowSystem ? Boolean(await options.runAs.allowSystem({ req })) : false
      if (!mayUseSystem) {
        throw new APIError(
          `This ${kind} is used by the workflow "${String(workflow.name)}", which runs as system (full access), and you are not allowed to change such a workflow. Set that workflow's "Run as" to "Author" or "Trigger user" first.`,
          403
        )
      }
    } else if (mode === 'author') {
      const author = toRunAsUserRef(workflow.runAsAuthor)
      if (!me || !author || author.relationTo !== me.relationTo || String(author.value) !== String(me.value)) {
        throw new APIError(
          `This ${kind} is used by the workflow "${String(workflow.name)}", which runs with the access of its author, another user. Save that workflow yourself first: it then runs with your access, and you can change its ${kind}s.`,
          403
        )
      }
    }
  }
  return undefined
}

/** The `runAs` and `runAsAuthor` fields of the workflows collection. */
export const createWorkflowRunAsFields = (options: WorkflowsPluginConfig, userCollections: string[]): Field[] => [
  {
    name: 'runAs',
    type: 'select',
    admin: {
      description:
        'Whose access the steps act with. "Author": the user who last saved this workflow. "Trigger user": the user whose action fired the trigger (public access when nobody was logged in; not available with scheduled and webhook triggers). "System": full access, for workflows that must do what no single user may; saving one needs a permission the site grants. Empty on a workflow saved before this setting existed, which runs as system. A new workflow runs as its author.',
      position: 'sidebar',
    },
    hooks: {
      // A duplicate does not inherit `system` or `author` from the workflow
      // it is made from. Payload's duplicate operation is a create that
      // starts from the stored document, so without this hook a copy of a
      // seeded workflow would ask for `system`, which is refused for
      // everybody without the `runAs.allowSystem` permission. Clearing the
      // value hands the copy to the rules for a new workflow in the hook
      // below: it runs as the user who made it, and a user who may choose
      // `system` can set it on the copy. `trigger-user` is kept, because
      // every user may choose it.
      beforeDuplicate: [({ value }) => (value === 'trigger-user' ? value : null)],
      beforeValidate: [createRunAsHook(options)],
    },
    // No `defaultValue`: Payload would also apply it to a stored workflow
    // without a value on its next save, and SQL adapters would make it the
    // column default, which turns every existing workflow into that mode.
    // The hook above sets the default on create only.
    options: RUN_AS_OPTIONS,
  },
  {
    name: 'runAsAuthor',
    type: 'relationship',
    admin: {
      description: 'The user who last saved this workflow. With "Run as: Author" the steps act with this user\'s access. Set automatically on every save.',
      position: 'sidebar',
      readOnly: true,
    },
    hooks: {
      // The author of the original is not the author of a duplicate. The
      // hook below sets the user who makes the copy; for a copy made by code
      // without a user it would otherwise fall back to the original's author.
      beforeDuplicate: [() => null],
      beforeValidate: [authorHook],
    },
    relationTo: userCollections,
  },
]

/**
 * The fields of a run that record who its steps acted as.
 *
 * The user is stored as plain text, not as a relationship like a workflow's
 * author, but in the shape a relationship to several collections reads as:
 * `{ relationTo: <collection slug>, value: <id as text> }`. A run is a record of what happened:
 * it must still say who it ran as after that account is deleted, and SQL
 * adapters remove a relationship together with the document it points at.
 * A queued run also has to tell "nobody was logged in" from "the user who
 * triggered this is gone", which a removed relationship cannot.
 */
export const createRunRunAsFields = (): Field[] => [
  {
    name: 'runAs',
    type: 'select',
    admin: {
      description: 'Whose access the steps of this run acted with. Empty on runs stored before this was recorded; those ran as system.',
      position: 'sidebar',
      readOnly: true,
    },
    options: RUN_AS_OPTIONS,
  },
  {
    name: 'runAsUser',
    type: 'group',
    admin: {
      description: 'The user this run acted as: the workflow\'s author, or the user who fired the trigger. Empty for a run as system, and when nobody was logged in.',
      position: 'sidebar',
    },
    fields: [
      {
        name: 'relationTo',
        type: 'text',
        admin: { description: 'Slug of the user\'s auth collection', readOnly: true },
        label: 'Collection',
      },
      {
        name: 'value',
        type: 'text',
        admin: { description: 'Id of the user', readOnly: true },
        label: 'User id',
      },
    ],
    label: 'Ran as user',
  },
]
