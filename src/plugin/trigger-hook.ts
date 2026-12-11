import type { Payload, PayloadRequest } from 'payload'

import { deferUntilCommitted } from '@xtr-dev/payload-tx'

import { applyTriggerPolicy, getPolicyPlans } from '../core/field-policy.js'
import { decideWorkflowStart } from '../core/loop-guard.js'
import { INTERNAL_READ_CONTEXT_KEY } from '../core/run-as.js'
import { WorkflowExecutor } from '../core/workflow-executor.js'
import { NOT_A_DRAFT } from '../core/workflow-status.js'
import { getPluginConfig } from './get-plugin-config.js'
import { getPluginLogger } from './logger.js'
import {
  DEFAULT_TRIGGER_CACHE_TTL_MS,
  getHookTriggers,
  selectMatchingTriggers
} from './trigger-cache.js'

export type TriggerType = 'collection' | 'global'

/**
 * Logged when a hook fires on a request whose database transaction has
 * already ended, in which case its workflows are not started.
 */
export const TRANSACTION_ENDED_IN_HOOK =
  'Workflow not started: the database transaction of the request that fired the trigger has already ended, so the change it made may have been rolled back'

/**
 * The parts of a PayloadRequest that trigger expressions may read as
 * `trigger.req`: the acting user and the request locale. Everything else on
 * the request (payload, transactionID, headers, the raw request) stays out of
 * the expression context.
 */
const toExpressionReq = (req: any) =>
  req && typeof req === 'object'
    ? { fallbackLocale: req.fallbackLocale, locale: req.locale, user: req.user }
    : req

/**
 * Copies hook arguments for the expression context, replacing each request
 * object with its plain projection from toExpressionReq.
 */
const toExpressionArgs = (args: any) => {
  const copy = { ...args }
  if ('req' in copy) {
    copy.req = toExpressionReq(copy.req)
  }
  if (copy.args && typeof copy.args === 'object' && 'req' in copy.args) {
    copy.args = { ...copy.args, req: toExpressionReq(copy.args.req) }
  }
  return copy
}

export interface TriggerConfig {
  type: TriggerType
  slug: string
  hookType: string
}

/**
 * Creates a unified hook handler for both collection and global triggers.
 * Works with the new relationship-based data model where triggers are a separate collection.
 */
export const createTriggerHook = (config: TriggerConfig) => {
  const { type, slug, hookType } = config

  // Build context based on trigger type. JSONata conditions and step inputs
  // are evaluated against this object as-is, so it must not hold the live
  // PayloadRequest: through `trigger.req.payload` an expression could reach
  // the whole Payload instance. Hook args carry req at the top level and, for
  // operation hooks (beforeOperation, me, refresh), also under `args.req`.
  //
  // The part of the field policy that holds for live expressions is applied
  // here already, so neither a condition nor a step input can read those
  // fields: everything an allowlist does not list, and with
  // `hideFromExpressions` the denied and hidden fields too. Without that
  // option denied fields stay in this live context and are only removed
  // from what is stored (see WorkflowExecutor.storedTrigger).
  const buildContext = (
    args: any,
    firedTrigger: any,
    payload: Payload
  ) => {
    const trigger = {
      ...toExpressionArgs(args),
      type,
      firedTrigger,
      ...(type === 'collection'
        ? { collection: slug }
        : { global: slug, operation: hookType }
      )
    }
    return {
      steps: {},
      trigger: applyTriggerPolicy(getPolicyPlans(payload, 'live'), trigger)
    }
  }

  return async function automationTriggerHook(args: any) {
    // Standard doc-lifecycle hooks (afterChange, beforeDelete, ...) receive req directly.
    // The auth override hooks `me` and `refresh` use a different contract — Payload calls
    // them as ({ args, user }), where `args` is the operation's own argument object and req
    // lives underneath it — hence the fallback. Neither this hook nor anything it calls ever
    // returns a value, so it can't accidentally short-circuit Payload's default me/refresh
    // operation logic (both hooks treat a defined return as "skip the built-in behavior").
    const req = 'req' in args ? args.req :
      'args' in args ? args.args.req :
      undefined

    if (!req) {
      throw new Error(`No request object found in ${type} hook arguments`)
    }

    // A read the plugin makes for itself (see INTERNAL_READ_CONTEXT_KEY).
    if (req.context?.[INTERNAL_READ_CONTEXT_KEY]) {
      return
    }

    const payload = req.payload
    // The plugin's own logger rather than `payload.logger`, so that
    // PAYLOAD_AUTOMATION_LOG_LEVEL also decides which lines of a
    // hook-triggered run are written.
    const logger = getPluginLogger(payload)

    try {
      logger.debug({
        triggerType: type,
        slug,
        hookType
      }, `${type} automation hook triggered`)

      // Step 1: Find all triggers that match this hook event. The trigger list
      // is cached per Payload instance, so a hook nobody listens to (afterRead
      // on a busy collection, for example) costs an in-memory filter instead
      // of a database query on every call.
      const pluginConfig = getPluginConfig(payload)
      const ttlMs = pluginConfig.triggerCacheTTL ?? DEFAULT_TRIGGER_CACHE_TTL_MS
      const matchingTriggers = selectMatchingTriggers(
        await getHookTriggers(payload, ttlMs),
        type,
        slug,
        hookType
      )

      if (matchingTriggers.length === 0) {
        logger.debug({
          triggerType: type,
          slug,
          hookType
        }, 'No matching triggers found')
        return
      }

      const executor = new WorkflowExecutor(payload, logger)

      // A hook that runs inside a database transaction must not run steps
      // yet: they would act on a document that can still be rolled back, and
      // Payload's job runner, which works in transactions of its own, cannot
      // see a step job inserted by the open one. Inline workflows therefore
      // start once that transaction has committed (`deferUntilCommitted`),
      // and not at all when it is rolled back. A queued workflow is only
      // recorded here, as a pending run plus its job; those are written
      // inside the transaction on purpose, so they are stored or rolled back
      // together with the triggering change.
      const queued = pluginConfig.execution?.mode === 'queue'
      let deferredWorkflows = 0

      const triggerIds = matchingTriggers.map((t) => t.id)

      // Step 2: Find all enabled, published workflows that reference any of
      // these triggers. A draft does not run (see workflow-status.ts).
      const { docs: workflows } = await payload.find({
        collection: 'workflows',
        depth: 2, // Load trigger and step details
        limit: 100,
        where: {
          and: [
            { enabled: { equals: true } },
            { triggers: { in: triggerIds } },
            NOT_A_DRAFT
          ]
        }
      })

      if (workflows.length === 0) {
        logger.debug({
          triggerType: type,
          slug,
          hookType,
          triggerIds
        }, 'No enabled, published workflows found for matching triggers')
        return
      }

      // Step 3: Execute each matching workflow
      for (const workflow of workflows) {
        // Find which trigger actually fired (for tracking in WorkflowRuns)
        const firedTrigger = matchingTriggers.find((trigger) => {
          const workflowTriggerIds = (workflow.triggers || []).map((t: any) =>
            typeof t === 'object' ? t.id : t
          )
          return workflowTriggerIds.includes(trigger.id)
        })

        if (!firedTrigger) {
          continue
        }

        const context = buildContext(args, firedTrigger, payload)

        // Before the condition, so it only sees what the run's user may
        // read. `execute` reuses the result.
        await executor.prepareRunAs(workflow, context, req)

        // Evaluate trigger condition if present
        if (firedTrigger.condition) {
          try {
            executor.warnAboutRemovedFields(workflow, 'trigger condition', [firedTrigger.condition], context)
            const conditionMet = await executor.evaluateCondition(firedTrigger.condition, context)
            if (!conditionMet) {
              logger.debug({
                workflowId: workflow.id,
                triggerId: firedTrigger.id,
                condition: firedTrigger.condition
              }, 'Workflow skipped due to unmet trigger condition')
              continue
            }
          } catch (error) {
            logger.error({
              workflowId: workflow.id,
              triggerId: firedTrigger.id,
              condition: firedTrigger.condition,
              error: error instanceof Error ? error.message : 'Unknown error'
            }, 'Failed to evaluate trigger condition')
            continue
          }
        }

        // After the condition, so a workflow that would not have started
        // anyway is not reported as stopped. Decided here and not when the
        // run starts: a deferred run starts after the commit, but where the
        // triggering change came from is a fact of this moment.
        const loopGuard = decideWorkflowStart(payload, pluginConfig, req, workflow, logger)
        if (!loopGuard.start) {
          continue
        }

        const runWorkflow = async (runReq: PayloadRequest): Promise<void> => {
          try {
            await executor.execute(workflow, context, runReq, firedTrigger, { depth: loopGuard.depth })
            logger.info({
              workflowId: workflow.id,
              workflowName: workflow.name,
              triggerId: firedTrigger.id,
              triggerName: firedTrigger.name,
              triggerType: type,
              slug,
              hookType
            }, 'Workflow executed successfully')
          } catch (error) {
            logger.error({
              workflowId: workflow.id,
              workflowName: workflow.name,
              triggerId: firedTrigger.id,
              triggerName: firedTrigger.name,
              triggerType: type,
              slug,
              hookType,
              error: error instanceof Error ? error.message : 'Unknown error'
            }, 'Workflow execution failed')
            // Don't throw to prevent breaking the original operation
          }
        }

        if (queued) {
          await runWorkflow(req)
          continue
        }

        // Deferred work gets a request without the (by then finished)
        // transaction, so the run's writes and its steps use their own.
        const deferral = await deferUntilCommitted(payload, req, runWorkflow)
        if (deferral.status === 'deferred') {
          deferredWorkflows += 1
          logger.debug({
            workflowId: workflow.id,
            triggerId: firedTrigger.id
          }, 'Workflow deferred until the triggering transaction has committed')
        } else if (deferral.status === 'no-transaction') {
          await runWorkflow(req)
        } else {
          // The request still carries a transaction, but the database no
          // longer holds it as open. Payload commits after an operation's
          // hooks, so a transaction that ended while its operation is still
          // under way was rolled back (by a failed operation that shared it)
          // or aborted by the database, and the change this hook reports is
          // not stored. The other way to get here is a request kept from an
          // operation that finished earlier, where it can no longer be told
          // how the transaction ended. Either way there is no commit left to
          // wait for, and starting the workflow now could act on a change
          // that does not exist, so it is not started and the log says why.
          logger.warn({
            workflowId: workflow.id,
            workflowName: workflow.name,
            triggerId: firedTrigger.id,
            triggerType: type,
            slug,
            hookType
          }, TRANSACTION_ENDED_IN_HOOK)
        }
      }

      logger.info({
        triggerType: type,
        slug,
        hookType,
        workflowCount: workflows.length
      }, deferredWorkflows > 0
        ? `${type} workflows deferred until the triggering transaction has committed`
        : `${type} workflow execution completed`)

    } catch (error) {
      logger.error({
        triggerType: type,
        slug,
        hookType,
        error: error instanceof Error ? error.message : 'Unknown error',
        errorStack: error instanceof Error ? error.stack : undefined
      }, `${type} hook execution failed`)
      // Don't throw to prevent breaking the original operation
    }
  }
}

// Convenience functions for creating hooks
export const createCollectionTriggerHook = (collectionSlug: string, hookType: string) =>
  createTriggerHook({ type: 'collection', slug: collectionSlug, hookType })

export const createGlobalTriggerHook = (globalSlug: string, hookType: string) =>
  createTriggerHook({ type: 'global', slug: globalSlug, hookType })
