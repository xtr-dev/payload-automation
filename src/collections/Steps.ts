import type { CollectionConfig } from 'payload'

import type { WorkflowsPluginConfig } from '../plugin/config-types.js'

import { adminUserAccess, resolveCollectionAccess } from './access.js'
import { withInUseDeleteGuard } from './in-use-delete-guard.js'
import { createSharedDefinitionGuard } from './run-as-fields.js'

import { refuseIfReferencedByReadOnlyWorkflow } from '../utils/readonly-access.js'

const collectReferencedStepIds = (workflow: Record<string, unknown>): (number | string)[] => {
  if (!Array.isArray(workflow.steps)) {
    return []
  }
  return workflow.steps
    .map((workflowStep) => {
      const step = (workflowStep as { step?: unknown })?.step
      return typeof step === 'object' && step !== null ? (step as { id: number | string }).id : step
    })
    .filter((stepId): stepId is number | string => stepId !== null && stepId !== undefined)
}

const readOnlyReferenceLock = refuseIfReferencedByReadOnlyWorkflow(
  (id) => ({ 'steps.step': { equals: id } }),
  collectReferencedStepIds
)

/**
 * Creates the automation-steps collection.
 * Steps are reusable building blocks that can be used across multiple workflows.
 */
export const createStepsCollection = (
  options: WorkflowsPluginConfig
): CollectionConfig => {
  // Build step type options from registered steps
  const stepTypeOptions = (options.steps ?? []).map(step => ({
    label: step.label || step.slug,
    value: step.slug,
  }))

  return {
    slug: 'automation-steps',
    access: resolveCollectionAccess(
      options,
      'automation-steps',
      {
        create: adminUserAccess,
        delete: adminUserAccess,
        // Step configs are JSON and can hold credentials (e.g. bearer tokens
        // for the HTTP request step), so reads are not public by default.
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
      defaultColumns: ['name', 'type', 'updatedAt'],
      description: 'Reusable step templates that can be used across workflows.',
      group: 'Automation',
      useAsTitle: 'name',
    },
    fields: [
      {
        name: 'name',
        type: 'text',
        admin: {
          description: 'Human-readable name for this step',
        },
        hooks: {
          // Not about the name: refuses the whole update when the step is
          // used by a workflow the user may not change (see the guard).
          beforeValidate: [createSharedDefinitionGuard(options, 'step', (id) => ({ 'steps.step': { equals: id } }))],
        },
        required: true,
      },
      {
        name: 'description',
        type: 'textarea',
        admin: {
          description: 'Optional description of what this step does',
        },
      },
      {
        name: 'type',
        type: 'select',
        admin: {
          description: 'The type of action this step performs',
        },
        options: stepTypeOptions,
        required: true,
      },
      // Step configuration
      {
        type: 'collapsible',
        label: 'Configuration',
        admin: {
          initCollapsed: false,
        },
        fields: [
          {
            name: 'config',
            type: 'json',
            admin: {
              description: 'Step configuration in JSON format. A string value is evaluated as a JSONata expression when the whole string is wrapped in {{ }}, for example "{{trigger.doc.id}}". Any other string is passed through as written.',
            },
            defaultValue: {},
          },
        ],
      },
      // Visual properties for workflow builder
      {
        type: 'collapsible',
        label: 'Appearance',
        admin: {
          initCollapsed: true,
        },
        fields: [
          {
            name: 'color',
            type: 'text',
            admin: {
              description: 'Color for the step node in the visual builder (hex code)',
              placeholder: '#3b82f6',
            },
            defaultValue: '#3b82f6',
          },
          {
            name: 'icon',
            type: 'text',
            admin: {
              description: 'Icon name for the step (optional)',
            },
          },
        ],
      },
      // Input validation schema (optional)
      {
        type: 'collapsible',
        label: 'Advanced',
        admin: {
          initCollapsed: true,
        },
        fields: [
          {
            name: 'inputValidation',
            type: 'json',
            admin: {
              description: 'Optional JSON schema for validating step inputs',
            },
          },
          {
            name: 'retryOnFailure',
            type: 'checkbox',
            admin: {
              description: 'Retry this step when it fails, in every workflow that uses it. The step only counts as failed, and the workflow\'s error handling only applies, after the last retry. These settings take precedence over the retry settings of a workflow whose error handling is "Retry".',
            },
            defaultValue: false,
          },
          {
            name: 'maxRetries',
            type: 'number',
            admin: {
              condition: (_, siblingData) => siblingData?.retryOnFailure === true,
              description: 'How many times the step is retried after a failed attempt (3 when empty; 3 means up to 4 attempts). 0 means never, also in a workflow whose error handling is "Retry".',
            },
            defaultValue: 3,
            min: 0,
          },
          {
            name: 'retryDelay',
            type: 'number',
            admin: {
              condition: (_, siblingData) => siblingData?.retryOnFailure === true,
              description: 'Milliseconds to wait before each retry (1000 when empty)',
            },
            defaultValue: 1000,
            min: 0,
          },
        ],
      },
      // Usage tracking
      {
        name: 'usageCount',
        type: 'number',
        admin: {
          description: 'Number of workflows using this step',
          readOnly: true,
          position: 'sidebar',
        },
        defaultValue: 0,
      },
    ],
    // No beforeChange check that `type` is set: the field is `required`, so
    // Payload refuses a step without one with a validation error (status 400)
    // that names the field. A check here would run first, and an error thrown
    // from a hook is answered with a 500 that says nothing.
    hooks: withInUseDeleteGuard(
      {},
      {
        kind: 'step',
        usedBy: (id) => ({ 'steps.step': { equals: id } }),
        usedByVersion: (id) => ({ 'version.steps.step': { equals: id } }),
      }
    ),
  }
}
