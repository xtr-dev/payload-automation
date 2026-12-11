import type { CollectionConfig, Config } from 'payload'

import { warnIfNoTransactions } from '@xtr-dev/payload-tx'

import type { WorkflowsPluginConfig } from './config-types.js'

import { createTriggersCollection } from '../collections/Triggers.js'
import { createStepsCollection } from '../collections/Steps.js'
import { createWorkflowCollection } from '../collections/Workflow.js'
import { createWorkflowRunsCollection } from '../collections/WorkflowRuns.js'
import { findUserCollections } from '../collections/run-as-fields.js'
import {
  createScheduledTriggersTask,
  DEFAULT_SCHEDULED_TRIGGERS_TICK,
  SCHEDULED_TRIGGERS_TASK_SLUG,
} from '../core/scheduled-triggers.js'
import { getPolicyPlans, normalizeFieldPolicy } from '../core/field-policy.js'
import { createAddressPolicy } from '../utils/internal-address.js'
import { withStepOutputCapture } from '../core/step-output-capture.js'
import { allCollectionHooks, allGlobalHooks } from '../triggers/hook-options.js'
import { describeError } from '../utils/describe-error.js'
import { WORKFLOW_RUN_TASK_SLUG } from '../core/workflow-executor.js'
import { createWorkflowRunTask } from '../core/workflow-run-task.js'
import { warnAboutEnabledDrafts } from '../core/workflow-status.js'
import { getConfigLogger, getPluginLogger } from './logger.js'
import { seedWorkflows } from './seed-workflows.js'
import { withTriggerCacheInvalidation } from './trigger-cache.js'
import { createCollectionTriggerHook, createGlobalTriggerHook } from './trigger-hook.js'
import { webhookEndpoint } from './webhook-endpoint.js'

export { getLogger } from './logger.js'

const applyCollectionsConfig = <T extends string>(
  pluginOptions: WorkflowsPluginConfig<T>,
  config: Config
) => {
  if (!config.collections) {
    config.collections = []
  }

  // A workflow's author is a relationship to the auth collections, which
  // therefore have to be known here.
  const userCollections = findUserCollections(config)

  // Add all automation collections
  config.collections.push(
    withTriggerCacheInvalidation(createTriggersCollection(pluginOptions)),
    createStepsCollection(pluginOptions),
    createWorkflowCollection(pluginOptions, userCollections),
    createWorkflowRunsCollection(pluginOptions)
  )
}

type AnyHook =
  CollectionConfig['hooks'] extends infer H
    ? H extends Record<string, unknown>
      ? NonNullable<H[keyof H]> extends (infer U)[]
        ? U
        : never
      : never
    : never

export const workflowsPlugin =
  <TSlug extends string>(pluginOptions: WorkflowsPluginConfig<TSlug>) =>
  (config: Config): Config => {
    // If the plugin is disabled, return config unchanged
    if (pluginOptions.enabled === false) {
      return config
    }

    // Throws on a field policy that contradicts itself (an allowlist and a
    // denylist for one collection), so the mistake stops the build instead
    // of silently picking one of the two.
    normalizeFieldPolicy(pluginOptions)
    // Likewise for the addresses the HTTP step may call: an entry that is
    // not an address, a range or a host name is reported now.
    createAddressPolicy(pluginOptions.httpStep?.allowInternalAddresses)

    applyCollectionsConfig<TSlug>(pluginOptions, config)

    // Registered at config time, not in onInit — Payload only serves endpoints
    // that exist on the config before init runs.
    if (!config.endpoints) {
      config.endpoints = []
    }
    config.endpoints.push(webhookEndpoint)

    const logger = getConfigLogger()

    // Register collection hooks
    if (config.collections && pluginOptions.collectionTriggers) {
      for (const [collectionSlug, triggerConfig] of Object.entries(pluginOptions.collectionTriggers)) {
        if (!triggerConfig) {
          continue
        }

        const collectionIndex = config.collections.findIndex(c => c.slug === collectionSlug)
        if (collectionIndex === -1) {
          logger.warn(`Collection '${collectionSlug}' not found in config.collections`)
          continue
        }

        const collection = config.collections[collectionIndex]

        if (!collection.hooks) {
          collection.hooks = {}
        }

        const hooksToRegister = triggerConfig === true
          ? { afterChange: true, afterDelete: true, afterRead: true }
          : triggerConfig

        Object.entries(hooksToRegister).forEach(([hookName, enabled]) => {
          if (!allCollectionHooks.includes(hookName)) {
            logger.warn(`Unknown hook '${hookName}' for collection '${collectionSlug}' — valid hooks are: ${allCollectionHooks.join(', ')}`)
            return
          }

          if (!enabled) {
            return
          }

          const hookKey = hookName as keyof typeof collection.hooks

          if (!collection.hooks![hookKey]) {
            collection.hooks![hookKey] = []
          }

          const automationHook = createCollectionTriggerHook(collectionSlug, hookKey)

          Object.defineProperty(automationHook, '__isAutomationHook', {
            value: true,
            enumerable: false
          })
          Object.defineProperty(automationHook, '__hookType', {
            value: hookKey,
            enumerable: false
          })

          ;(collection.hooks![hookKey] as Array<unknown>).push(automationHook)

          logger.debug(`Registered ${hookKey} hook for collection '${collectionSlug}'`)
        })
      }
    }

    // Register global hooks
    if (config.globals && pluginOptions.globalTriggers) {
      for (const [globalSlug, triggerConfig] of Object.entries(pluginOptions.globalTriggers)) {
        if (!triggerConfig) {
          continue
        }

        const globalIndex = config.globals.findIndex(g => g.slug === globalSlug)
        if (globalIndex === -1) {
          logger.warn(`Global '${globalSlug}' not found in config.globals`)
          continue
        }

        const global = config.globals[globalIndex]

        if (!global.hooks) {
          global.hooks = {}
        }

        const hooksToRegister = triggerConfig === true
          ? { afterChange: true, afterRead: true }
          : triggerConfig

        Object.entries(hooksToRegister).forEach(([hookName, enabled]) => {
          if (!allGlobalHooks.includes(hookName)) {
            logger.warn(`Unknown hook '${hookName}' for global '${globalSlug}' — valid hooks are: ${allGlobalHooks.join(', ')}`)
            return
          }

          if (!enabled) {
            return
          }

          const hookKey = hookName as keyof typeof global.hooks

          if (!global.hooks![hookKey]) {
            global.hooks![hookKey] = []
          }

          const automationHook = createGlobalTriggerHook(globalSlug, hookKey)

          Object.defineProperty(automationHook, '__isAutomationHook', {
            value: true,
            enumerable: false
          })
          Object.defineProperty(automationHook, '__hookType', {
            value: hookKey,
            enumerable: false
          })

          ;(global.hooks![hookKey] as Array<unknown>).push(automationHook)

          logger.debug(`Registered ${hookKey} hook for global '${globalSlug}'`)
        })
      }
    }

    // Register step tasks. The host's `jobs` config can have any shape: absent,
    // or with other settings (`autoRun`, `deleteJobOnComplete`, …) and no
    // `tasks` array at all, which Payload allows. The step types have to be
    // registered in every one of them, because a step whose task Payload does
    // not know cannot be queued. The config and the array are copied, so the
    // host's other settings are kept and its own objects are not changed.
    const jobs = { ...config.jobs, tasks: [...(config.jobs?.tasks ?? [])] }
    config.jobs = jobs

    for (const step of pluginOptions.steps ?? []) {
      if (!jobs.tasks.find(task => task.slug === step.slug)) {
        jobs.tasks.push(step)
      }
    }

    // Any task can be used as a workflow step, so every task registered so far
    // reports its output to the executor directly (see step-output-capture.ts).
    config.jobs.tasks = (config.jobs.tasks ?? []).map(withStepOutputCapture)

    // Queued execution needs a task that runs a pending workflow run's steps.
    if (pluginOptions.execution?.mode === 'queue') {
      if (!config.jobs.tasks) {
        config.jobs.tasks = []
      }
      if (!config.jobs.tasks.find(task => task.slug === WORKFLOW_RUN_TASK_SLUG)) {
        config.jobs.tasks.push(createWorkflowRunTask())
      }
    }

    // Scheduled triggers fire from a task that Payload's scheduler queues
    // every tick. Added after withStepOutputCapture: it is not a step.
    if (pluginOptions.scheduledTriggers !== false) {
      if (!config.jobs.tasks) {
        config.jobs.tasks = []
      }
      if (!config.jobs.tasks.find(task => task.slug === SCHEDULED_TRIGGERS_TASK_SLUG)) {
        config.jobs.tasks.push(createScheduledTriggersTask(
          pluginOptions.scheduledTriggers?.tick ?? DEFAULT_SCHEDULED_TRIGGERS_TICK,
          pluginOptions.scheduledTriggers?.queue ?? 'default'
        ))
      }
    }

    // Extend payload-jobs collection with automation context fields
    const existingJobsOverrides = config.jobs.jobsCollectionOverrides
    config.jobs.jobsCollectionOverrides = ({ defaultJobsCollection }) => {
      // Apply any existing overrides first
      const collection = existingJobsOverrides
        ? existingJobsOverrides({ defaultJobsCollection })
        : defaultJobsCollection

      return {
        ...collection,
        fields: [
          ...collection.fields,
          // Structured automation context fields for admin UI integration
          {
            name: 'automationWorkflow',
            type: 'relationship',
            relationTo: 'workflows',
            admin: {
              position: 'sidebar',
              readOnly: true,
              description: 'Workflow that created this job',
            },
          },
          {
            name: 'automationWorkflowRun',
            type: 'relationship',
            relationTo: 'workflow-runs',
            admin: {
              position: 'sidebar',
              readOnly: true,
              description: 'Workflow run that created this job',
            },
          },
          {
            name: 'automationTrigger',
            type: 'relationship',
            relationTo: 'automation-triggers',
            admin: {
              position: 'sidebar',
              readOnly: true,
              description: 'Trigger that initiated the workflow',
            },
          },
          {
            name: 'automationStepName',
            type: 'text',
            admin: {
              position: 'sidebar',
              readOnly: true,
              description: 'Name of the workflow step that created this job',
            },
          },
        ],
        admin: {
          ...collection.admin,
          listSearchableFields: [
            ...(collection.admin?.listSearchableFields || []),
          ],
          defaultColumns: [
            ...(collection.admin?.defaultColumns || ['taskSlug', 'queue', 'processing', 'completedAt']),
          ],
        },
      }
    }

    // Set up onInit
    const incomingOnInit = config.onInit
    config.onInit = async (payload) => {
      if (incomingOnInit) {
        await incomingOnInit(payload)
      }

      const logger = getPluginLogger(payload)
      logger.info('Automation plugin initialized')

      // A workflow run writes several documents (the run, a job per step,
      // whatever its steps change), and on a database without transactions a
      // failure halfway leaves the earlier ones in place. Payload's adapters
      // run without transactions silently, so the host is told once at
      // startup. The check is only advice: when it cannot be made, the
      // plugin starts as it would have without it.
      try {
        await warnIfNoTransactions(payload, { plugin: '@xtr-dev/payload-automation' })
      } catch (error) {
        logger.debug(
          { error: describeError(error) },
          'Could not check whether the database supports transactions'
        )
      }

      // Mistakes in the field policy that only show against the finished
      // config: a slug that does not exist, an allowlisted field that
      // `hiddenFields` removes anyway.
      for (const note of getPolicyPlans(payload, 'stored')?.notes ?? []) {
        logger.warn(`Field policy: ${note}`)
      }

      const collectionCount = Object.keys(pluginOptions.collectionTriggers || {}).length
      const globalCount = Object.keys(pluginOptions.globalTriggers || {}).length
      const stepCount = pluginOptions.steps?.length || 0

      // Seed workflows if configured
      if (pluginOptions.seedWorkflows && pluginOptions.seedWorkflows.length > 0) {
        await seedWorkflows(payload, pluginOptions.seedWorkflows, logger)
      }

      // After seeding, which publishes the seeded workflows an earlier
      // version stored as drafts, so those are not reported.
      await warnAboutEnabledDrafts(payload, logger)

        logger.info(`Plugin configuration: ${collectionCount} collection triggers, ${globalCount} global triggers, ${stepCount} steps`
      )
    }

    if (!config.custom) {
      config.custom = {}
    }
    if (!config.custom.pluginConfigs) {
      config.custom.pluginConfigs = {}
    }
    config.custom.pluginConfigs['@xtr-dev/payload-automation'] = pluginOptions

    return config
  }
