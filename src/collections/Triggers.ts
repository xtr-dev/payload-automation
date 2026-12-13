import type { CollectionConfig, SelectFieldSingleValidation } from 'payload'

import { ValidationError } from 'payload'
import { select as selectValidator } from 'payload/shared'

import type { WorkflowsPluginConfig } from '../plugin/config-types.js'

import { adminUserAccess, resolveCollectionAccess } from './access.js'
import { WEBHOOK_SECRET_OPTIONAL_CONTEXT_KEY } from './duplicate-workflow.js'
import { withInUseDeleteGuard } from './in-use-delete-guard.js'
import { createSharedDefinitionGuard } from './run-as-fields.js'
import { USERLESS_TRIGGER_TYPES } from '../core/run-as.js'
import { allGlobalHooks, collectionHookOptions } from '../triggers/hook-options.js'
import { fieldErrorLabel } from '../utils/field-label.js'
import { refuseIfReferencedByReadOnlyWorkflow } from '../utils/readonly-access.js'
import { findScheduleProblem } from '../utils/schedule.js'
import { hashWebhookSecret, normalizeWebhookPath } from '../utils/webhook.js'

const collectReferencedTriggerIds = (workflow: Record<string, unknown>): (number | string)[] => {
  if (!Array.isArray(workflow.triggers)) {
    return []
  }
  return workflow.triggers
    .map((trigger) => (typeof trigger === 'object' && trigger !== null ? (trigger as { id: number | string }).id : trigger))
    .filter((triggerId): triggerId is number | string => triggerId !== null && triggerId !== undefined)
}

const readOnlyReferenceLock = refuseIfReferencedByReadOnlyWorkflow(
  (id) => ({ triggers: { contains: id } }),
  collectReferencedTriggerIds
)

/**
 * Validates the `hook` select of a trigger against the trigger's type.
 * A global-hook trigger saved with a collection-only hook (afterDelete,
 * afterLogin, ...) would never fire, because Payload has no such hook on
 * globals. It is refused on save, through the admin panel and the API alike,
 * with a message that names the valid hooks. Every other case falls through to
 * Payload's own check that the value is one of the field's options.
 */
const validateHookForTriggerType: SelectFieldSingleValidation = (value, args) => {
  const type = (args.siblingData as { type?: unknown } | undefined)?.type
  if (type === 'global-hook' && typeof value === 'string' && value && !allGlobalHooks.includes(value)) {
    return `"${value}" is a collection hook that globals do not have. Hooks available for a global hook trigger: ${allGlobalHooks.join(', ')}.`
  }
  return selectValidator(value, args)
}

/**
 * Creates the automation-triggers collection.
 * Triggers are reusable and can be shared across multiple workflows.
 */
export const createTriggersCollection = <T extends string>(
  options: WorkflowsPluginConfig<T>
): CollectionConfig => {
  const collectionSlugs = Object.keys(options.collectionTriggers || {})
  const globalSlugs = Object.keys(options.globalTriggers || {})

  return {
    slug: 'automation-triggers',
    access: resolveCollectionAccess(
      options,
      'automation-triggers',
      {
        create: adminUserAccess,
        delete: adminUserAccess,
        read: adminUserAccess,
        // This collection has no versions or drafts; readVersions is set so
        // enabling them later does not fall back to Payload's default of
        // "any logged-in user". unlock releases another user's edit lock.
        readVersions: adminUserAccess,
        unlock: adminUserAccess,
        update: adminUserAccess,
      },
      {
        // Applied on top of the defaults and any `access` override: a
        // document a read-only workflow references stays locked.
        delete: readOnlyReferenceLock,
        update: readOnlyReferenceLock,
      },
    ),
    admin: {
      defaultColumns: ['name', 'type', 'target', 'updatedAt'],
      description: 'Reusable trigger definitions that can be shared across workflows.',
      group: 'Automation',
      useAsTitle: 'name',
    },
    fields: [
      {
        name: 'name',
        type: 'text',
        admin: {
          description: 'Human-readable name for this trigger',
        },
        hooks: {
          // Not about the name: refuses the whole update when the trigger is
          // used by a workflow the user may not change (see the guard).
          beforeValidate: [createSharedDefinitionGuard(options, 'trigger', (id) => ({ triggers: { contains: id } }))],
        },
        required: true,
      },
      {
        name: 'description',
        type: 'textarea',
        admin: {
          description: 'Optional description of when this trigger fires',
        },
      },
      {
        name: 'type',
        type: 'select',
        admin: {
          description: 'The type of event that will fire this trigger',
        },
        defaultValue: 'collection-hook',
        options: [
          { label: 'Collection Hook', value: 'collection-hook' },
          { label: 'Global Hook', value: 'global-hook' },
          { label: 'Scheduled (Cron)', value: 'scheduled' },
          { label: 'Webhook', value: 'webhook' },
          { label: 'Manual', value: 'manual' },
        ],
        required: true,
      },
      // Virtual field to show human-readable target
      {
        name: 'target',
        type: 'text',
        admin: {
          readOnly: true,
          description: 'The target of this trigger',
        },
        hooks: {
          beforeChange: [
            ({ siblingData }) => {
              // Compute target based on type
              if (siblingData.type === 'collection-hook') {
                return `${siblingData.collectionSlug}.${siblingData.hook}`
              } else if (siblingData.type === 'global-hook') {
                return `${siblingData.globalSlug}.${siblingData.hook}`
              } else if (siblingData.type === 'scheduled') {
                return siblingData.schedule || 'Not configured'
              } else if (siblingData.type === 'webhook') {
                return siblingData.webhookPath || 'Not configured'
              }
              return 'Manual trigger'
            }
          ]
        }
      },
      // Collection Hook fields
      {
        name: 'collectionSlug',
        type: 'select',
        admin: {
          condition: (_, siblingData) => siblingData?.type === 'collection-hook',
          description: 'The collection to watch for events',
        },
        options: collectionSlugs.map(slug => ({ label: slug, value: slug })),
      },
      {
        name: 'hook',
        type: 'select',
        admin: {
          condition: (_, siblingData) =>
            siblingData?.type === 'collection-hook' || siblingData?.type === 'global-hook',
          description: 'The specific hook event to listen for',
        },
        // One select serves both trigger types. Its options are the collection
        // hooks, a superset of the global hooks; filterOptions narrows the
        // admin dropdown to the hooks Payload fires on a global when the
        // trigger is a global-hook trigger.
        filterOptions: ({ options, siblingData }) =>
          (siblingData as { type?: unknown } | undefined)?.type === 'global-hook'
            ? options.filter((option) => allGlobalHooks.includes(typeof option === 'string' ? option : option.value))
            : options,
        validate: validateHookForTriggerType,
        options: collectionHookOptions.map(opt => ({ label: opt.label, value: opt.value })),
      },
      // Global Hook fields
      {
        name: 'globalSlug',
        type: 'select',
        admin: {
          condition: (_, siblingData) => siblingData?.type === 'global-hook',
          description: 'The global to watch for events',
        },
        options: globalSlugs.map(slug => ({ label: slug, value: slug })),
      },
      // Scheduled fields
      {
        name: 'schedule',
        type: 'text',
        admin: {
          condition: (_, siblingData) => siblingData?.type === 'scheduled',
          description:
            'Cron expression (e.g., "0 9 * * *" for 9 AM daily; an optional leading seconds field is supported). Fired by the plugin\'s scheduled job task, which needs a running Payload job runner.',
          placeholder: '0 9 * * *',
        },
      },
      {
        name: 'timezone',
        type: 'text',
        admin: {
          condition: (_, siblingData) => siblingData?.type === 'scheduled',
          description:
            'IANA timezone the schedule is evaluated in (e.g., "Europe/Amsterdam"). Leave empty to use the server\'s timezone.',
          placeholder: 'Europe/Amsterdam',
        },
      },
      {
        // Written by the scheduler (scheduled-triggers.ts) when it claims an
        // occurrence, and by the beforeChange hook below when the schedule
        // changes. Field access refuses client-supplied values, so saving an
        // admin form opened before the last fire cannot move it back in time
        // and make an occurrence fire twice.
        name: 'lastFiredAt',
        type: 'date',
        access: {
          create: () => false,
          update: () => false,
        },
        admin: {
          condition: (_, siblingData) => siblingData?.type === 'scheduled',
          date: { pickerAppearance: 'dayAndTime' },
          description:
            'When the scheduler last fired this trigger. Set to the save time when the schedule is created or changed, so only occurrences after that fire.',
          position: 'sidebar',
          readOnly: true,
        },
      },
      // Webhook fields
      {
        name: 'webhookPath',
        type: 'text',
        admin: {
          condition: (_, siblingData) => siblingData?.type === 'webhook',
          description:
            'Single path segment for this webhook. The endpoint is served at POST /api/automation/webhooks/<path>',
          placeholder: 'my-webhook',
        },
      },
      {
        // Write-only input for the webhook secret. It is a virtual field, so
        // nothing is stored under this name: the beforeChange hook below
        // hashes a submitted value into webhookSecretHash. Reads therefore
        // never return the secret, while the field stays readable as far as
        // field access goes, which Payload's admin UI needs to render it (it
        // omits fields the user cannot read). Who may set it is decided by
        // the collection's access: admin users by default.
        name: 'webhookSecret',
        type: 'text',
        admin: {
          condition: (_, siblingData) => siblingData?.type === 'webhook',
          description:
            'Shared secret the caller must send in the X-Webhook-Secret header (or as an Authorization bearer token). Only a hash is stored: the secret is never shown again after saving. Leave empty to keep the current secret; enter a new one to rotate it.',
          // Payload makes a virtual field read-only in the admin panel unless
          // the config says otherwise, on the assumption that a virtual field
          // is computed. This one is an input: without the explicit `false`
          // the panel renders it disabled, and a secret can only be set
          // through the API.
          readOnly: false,
          components: {
            // A password input: the secret is not readable on screen while
            // it is typed, and the browser neither autofills it nor offers
            // earlier entries. Payload has no admin option that turns a text
            // field's input into a password input, hence the component. The
            // field itself stays a text field, so nothing changes in the
            // API or the database.
            Field: '@xtr-dev/payload-automation/client#WebhookSecretField',
          },
        },
        hooks: {
          // Guards against a value lingering on the document returned by a
          // create or update operation.
          afterRead: [() => null],
        },
        virtual: true,
      },
      {
        // SHA-256 of the webhook secret, compared timing-safe by the webhook
        // endpoint. Hidden fields are left out of API responses and the admin
        // UI. Field access refuses client-supplied values on create and
        // update, so the hash can only come from the beforeChange hook (or a
        // Local API call with overrideAccess, such as seeding).
        name: 'webhookSecretHash',
        type: 'text',
        access: {
          create: () => false,
          update: () => false,
        },
        hidden: true,
        index: true,
      },
      // Condition configuration
      {
        type: 'collapsible',
        label: 'Condition',
        admin: {
          initCollapsed: true,
        },
        fields: [
          {
            name: 'condition',
            type: 'code',
            admin: {
              description: 'JSONata expression that must evaluate to true for this trigger to fire. Leave empty to always fire. Example: trigger.doc._status = "published"',
              language: 'javascript',
            },
          },
          {
            name: 'conditionDescription',
            type: 'text',
            admin: {
              description: 'Human-readable explanation of the condition (for documentation)',
              placeholder: 'e.g., "Only when status is published"',
            },
          },
        ],
      },
      // Usage tracking
      {
        name: 'usageCount',
        type: 'number',
        admin: {
          description: 'Number of workflows using this trigger',
          readOnly: true,
          position: 'sidebar',
        },
        defaultValue: 0,
      },
    ],
    hooks: withInUseDeleteGuard({
      beforeChange: [
        // Validate required fields based on type. Every refusal is a
        // ValidationError on the field it is about: Payload answers those
        // with status 400 and the admin form shows the message under the
        // field, where any other error becomes a 500 "Something went wrong".
        // The checks are in a collection hook and not in the fields'
        // `validate`, because several of them also store a normalized value.
        //
        // Each error carries the field's label, as Payload's own validation
        // errors do, so the message names "Webhook Secret" and not
        // `webhookSecret`.
        ({ collection, data, operation, originalDoc, req }) => {
          const refuse = (path: string, message: string): never => {
            throw new ValidationError({
              collection: 'automation-triggers',
              errors: [{ label: fieldErrorLabel(collection, path), message, path }],
              req,
            })
          }
          if (operation === 'create' || operation === 'update') {
            if (data?.type === 'collection-hook' && !data?.collectionSlug) {
              refuse('collectionSlug', 'Collection is required for collection hook triggers')
            }
            if (data?.type === 'global-hook' && !data?.globalSlug) {
              refuse('globalSlug', 'Global is required for global hook triggers')
            }
            if ((data?.type === 'collection-hook' || data?.type === 'global-hook') && !data?.hook) {
              refuse('hook', 'Hook type is required')
            }
            if (data?.type === 'scheduled' && !data?.schedule) {
              refuse('schedule', 'Schedule is required for scheduled triggers')
            }
            if (data?.type === 'scheduled' && typeof data.schedule === 'string') {
              if (typeof data.timezone === 'string') {
                data.timezone = data.timezone.trim() || null
              }
              const problem = findScheduleProblem(data.schedule, data.timezone)
              if (problem) {
                refuse(problem.field, problem.message)
              }
              // Occurrences before the schedule was saved are not owed: start
              // counting from now, so a new or edited schedule neither fires
              // immediately for the past nor skips its first occurrence.
              const scheduleChanged =
                operation === 'create' ||
                originalDoc?.type !== 'scheduled' ||
                originalDoc?.schedule !== data.schedule ||
                (originalDoc?.timezone ?? null) !== (data.timezone ?? null)
              if (scheduleChanged) {
                data.lastFiredAt = new Date().toISOString()
              }
            }
            if (data?.type === 'webhook' && !data?.webhookPath) {
              refuse('webhookPath', 'Webhook path is required for webhook triggers')
            }
            // The runtime endpoint matches paths after stripping leading/trailing
            // slashes (normalizeWebhookPath), so "/my-webhook" and "my-webhook"
            // are the same trigger. Normalize before validating and store the
            // normalized form, rather than rejecting a spelling the endpoint
            // itself accepts.
            if (data?.type === 'webhook' && typeof data.webhookPath === 'string') {
              const normalizedPath = normalizeWebhookPath(data.webhookPath)
              if (!normalizedPath || /[/\s]/.test(normalizedPath)) {
                refuse('webhookPath', 'Webhook path must be a single path segment without whitespace')
              }
              data.webhookPath = normalizedPath
            }
            // Store only the hash of a submitted secret. An empty or missing
            // value keeps the current hash, so saving the admin form without
            // retyping the secret does not clear it. The check runs whatever
            // the submitted type, so a partial update that only sends a new
            // secret still rotates it.
            if (typeof data?.webhookSecret === 'string' && data.webhookSecret.length > 0) {
              data.webhookSecretHash = hashWebhookSecret(data.webhookSecret)
            }
            if (data) {
              delete data.webhookSecret
            }
            // A webhook trigger is not saved without a secret: the endpoint
            // refuses a trigger that has none, so it would look configured
            // and never fire. Two writes are let through, both marked on the
            // request's context by the plugin itself: the copy of a webhook
            // trigger made when a workflow is duplicated (a secret is never
            // copied, and the copy must not fire before somebody gives it
            // one), and the usage-count writes of the workflows collection,
            // which change nothing about the trigger.
            const type = data?.type ?? originalDoc?.type
            const secretOptional = req?.context?.[WEBHOOK_SECRET_OPTIONAL_CONTEXT_KEY] === true
            if (type === 'webhook' && !secretOptional && !(data?.webhookSecretHash ?? originalDoc?.webhookSecretHash)) {
              refuse('webhookSecret', 'Webhook secret is required for webhook triggers')
            }
          }
          return data
        },
        // A workflow that runs as the trigger user cannot have a trigger
        // that fires without a user. The workflow refuses such a trigger
        // when it is saved; this refuses the other way in, turning a
        // trigger the workflow already has into one.
        async ({ collection, data, operation, originalDoc, req }) => {
          const type = data?.type ?? originalDoc?.type
          if (operation !== 'update' || originalDoc?.id === undefined || !USERLESS_TRIGGER_TYPES.includes(type)) {
            return data
          }
          const { docs } = await req.payload.find({
            collection: 'workflows',
            depth: 0,
            limit: 1,
            pagination: false,
            req,
            where: {
              and: [
                { triggers: { contains: originalDoc.id } },
                { runAs: { equals: 'trigger-user' } },
              ],
            },
          })
          if (docs.length > 0) {
            throw new ValidationError({
              collection: 'automation-triggers',
              errors: [{
                label: fieldErrorLabel(collection, 'type'),
                message: `The workflow "${String(docs[0].name)}" uses this trigger and runs as the trigger user. A scheduled or webhook trigger fires without a user, so change that workflow's "Run as" setting first.`,
                path: 'type',
              }],
              req,
            })
          }
          return data
        },
      ],
    }, {
      kind: 'trigger',
      usedBy: (id) => ({ triggers: { contains: id } }),
      usedByVersion: (id) => ({ 'version.triggers': { contains: id } }),
    }),
  }
}
