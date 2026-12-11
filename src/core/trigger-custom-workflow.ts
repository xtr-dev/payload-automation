import type { Payload, PayloadRequest } from 'payload'

import { deferUntilCommitted } from '@xtr-dev/payload-tx'

import { getPluginConfig } from '../plugin/get-plugin-config.js'
import { getPluginLogger } from '../plugin/logger.js'
import { decideWorkflowStart } from './loop-guard.js'
import { transactionEndedMessage } from './transaction-ended.js'
import { type ExecutionContext, type PayloadWorkflow, WorkflowExecutor } from './workflow-executor.js'
import { draftWorkflowMessage, isDraftWorkflow } from './workflow-status.js'

export interface CustomTriggerOptions {
  /**
   * Data to pass to the workflow execution context
   */
  data?: Record<string, unknown>

  /**
   * Optional PayloadRequest to use for the workflow execution
   * If not provided, a minimal request will be created.
   *
   * When the request is part of an open database transaction, the workflows
   * start once that transaction has committed; see `TriggerResult.deferred`.
   */
  req?: PayloadRequest

  /**
   * The trigger type to match. Defaults to `'manual'`, the type meant for
   * starting workflows from code. A trigger's type is one of the plugin's
   * built-in types (`manual`, `collection-hook`, `global-hook`, `scheduled`,
   * `webhook`); custom trigger types do not exist, so any other value matches
   * no workflow.
   */
  slug?: string

  /**
   * Optional user information for tracking who triggered the workflow
   */
  user?: {
    email?: string
    id?: string
  }
}

export interface TriggerResult {
  /**
   * Only on a deferred result (`deferred: true`). Settles when the transaction
   * of the `req` that was passed in has ended:
   * - resolves to the result of the run (a `TriggerResult` with the real
   *   `runId` and the final `status`) after the commit, once the last step is
   *   done;
   * - resolves to `null` when the transaction was rolled back or its commit
   *   failed. No run was started or stored.
   * - rejects when the run could not be created after the commit, where a
   *   call outside a transaction would have thrown. Ignoring the promise is
   *   safe: the rejection is logged and never counts as unhandled.
   *
   * The adapter's `commitTransaction` itself waits for the run, so right
   * after the commit this promise is already settled.
   */
  completion?: Promise<null | TriggerResult>
  /**
   * `true` when the call was made with a `req` that is part of an open
   * database transaction (and the plugin runs workflows inline). The steps
   * cannot run inside that transaction, so nothing has happened yet: the run
   * is created and executed when the transaction commits, and not at all
   * when it is rolled back. `status` is `'triggered'`, `runId` is an empty
   * string because no run exists yet, and `completion` gives the outcome.
   */
  deferred?: boolean
  /**
   * `true` when the run finished and was deleted from `workflow-runs`
   * because the workflow's `discardRunWhen` expression was true. `runId` then
   * refers to a run that is no longer stored.
   */
  discarded?: boolean
  error?: string
  /**
   * The id of the run. An empty string whenever no run exists: on a deferred
   * result, on a skipped one, and on a failed one whose workflow failed
   * before its run was created.
   */
  runId: number | string
  /**
   * Only on a skipped result: why the workflow was not started.
   * - `'draft'`: the workflow is a draft (`_status: 'draft'`). Only published
   *   workflows run.
   * - `'condition'`: the `condition` of its trigger document was false for
   *   this call's data, or could not be evaluated, which counts as false. A
   *   workflow with several trigger documents of the type that was fired is
   *   skipped only when none of them lets it start.
   * - `'loop-self'`: the call was made with the `req` of a step of this same
   *   workflow, and a workflow is not started by its own steps (plugin
   *   option `loopGuard.allowSelfTrigger`).
   * - `'loop-depth'`: the call was made with the `req` of a step, and the
   *   run would be deeper in a chain of workflows starting workflows than
   *   the plugin option `loopGuard.maxDepth` allows.
   */
  reason?: 'condition' | 'draft' | 'loop-depth' | 'loop-self'
  /**
   * `'skipped'`: the workflow was not started; `reason` says why. No run was
   * created or stored and `runId` is an empty string.
   */
  status: 'failed' | 'skipped' | 'triggered'
  workflowId: string
  workflowName: string
}

/** A trigger document as it is populated on a workflow read with `depth` 1 or more. */
type StoredTrigger = { condition?: null | string; id?: number | string; name?: string; type?: string }

/**
 * The trigger documents of `workflow` that have the type `triggerType`. A
 * trigger that is not populated (only its id is known) has no type to
 * compare and is left out.
 */
const triggersOfType = (workflow: Record<string, unknown>, triggerType: string): StoredTrigger[] =>
  (Array.isArray(workflow.triggers) ? workflow.triggers : []).filter(
    (trigger): trigger is StoredTrigger =>
      trigger !== null && typeof trigger === 'object' && (trigger as StoredTrigger).type === triggerType
  )

/**
 * Decides which of a workflow's trigger documents a start from code fires,
 * the way a hook decides it for a hook trigger: a trigger without a
 * `condition` fires, one with a condition fires when that is true for
 * `context`. Returns the first trigger that fires, or undefined when none
 * does, in which case the workflow must not start.
 *
 * Like the hook, this first reduces the trigger in `context` to what the
 * run's user may read (`prepareRunAs`), so a condition cannot act on a value
 * that user may not see. A condition that fails to evaluate counts as false
 * (`evaluateCondition` logs it).
 */
const selectFiredTrigger = async (
  executor: WorkflowExecutor,
  workflow: PayloadWorkflow,
  candidates: StoredTrigger[],
  context: ExecutionContext,
  req: PayloadRequest
): Promise<StoredTrigger | undefined> => {
  const unconditional = candidates.find((trigger) => !trigger.condition)
  if (unconditional) {
    return unconditional
  }
  await executor.prepareRunAs(workflow, context, req)
  for (const trigger of candidates) {
    const condition = trigger.condition as string
    executor.warnAboutRemovedFields(workflow, 'trigger condition', [condition], context)
    if (await executor.evaluateCondition(condition, context)) {
      return trigger
    }
  }
  return undefined
}

/**
 * What the caller gets back for a workflow that was not started because it
 * is a draft or because its trigger condition was false. There is no run,
 * hence the empty `runId`.
 */
const skippedResult = (
  workflowId: string,
  workflowName: string,
  reason: NonNullable<TriggerResult['reason']>
): TriggerResult => ({
  reason,
  runId: '',
  status: 'skipped',
  workflowId,
  workflowName
})

/**
 * Whether the plugin records trigger-fired runs as pending and leaves their
 * steps to the job runner (`execution.mode: 'queue'`).
 */
const isQueueMode = (payload: Payload): boolean => getPluginConfig(payload).execution?.mode === 'queue'

/**
 * What a caller inside an open transaction gets back for a workflow that
 * starts after the commit. There is no run yet, hence the empty `runId`.
 */
const deferredResult = (
  completion: Promise<null | TriggerResult>,
  workflowId: string,
  workflowName: string
): TriggerResult => ({
  completion,
  deferred: true,
  runId: '',
  status: 'triggered',
  workflowId,
  workflowName
})

/**
 * Starts every enabled workflow that has a trigger of type **Manual**.
 * Workflows with `enabled: false` are left out. Resolves to one result per
 * enabled workflow with such a trigger; an empty array when there is none.
 *
 * A draft workflow (`_status: 'draft'`) is not started: only published
 * workflows run. Its result has `status: 'skipped'`, `reason: 'draft'` and
 * an empty `runId`.
 *
 * A trigger document's `condition` is evaluated against this call's context
 * (`trigger.data`, `trigger.type`, `trigger.triggeredAt`, `trigger.user`),
 * as it is for a hook trigger. A workflow whose condition is false is not
 * started and its result has `status: 'skipped'`, `reason: 'condition'` and
 * an empty `runId`.
 *
 * With a `req` that is part of an open database transaction the workflows
 * start after its commit, and every result is a deferred one (see
 * `TriggerResult.deferred`). With a `req` whose transaction has already
 * ended no workflow is started and every result has `status: 'failed'`.
 *
 * @example
 * ```typescript
 * await triggerCustomWorkflow(payload, {
 *   data: {
 *     source: 'external-api',
 *     recordCount: 100,
 *     importedAt: new Date().toISOString()
 *   }
 * })
 * ```
 */
export async function triggerCustomWorkflow(
  payload: Payload,
  options: CustomTriggerOptions
): Promise<TriggerResult[]> {
  const { slug = 'manual', data = {}, req, user } = options

  const logger = getPluginLogger(payload)

  logger.info({
    hasData: Object.keys(data).length > 0,
    hasUser: !!user,
    triggerSlug: slug
  }, 'Triggering custom workflow')

  try {
    // Find workflows with matching custom trigger
    const workflows = await payload.find({
      collection: 'workflows',
      depth: 2,
      limit: 100,
      where: {
        enabled: {
          equals: true
        },
        'triggers.type': {
          equals: slug
        }
      }
    })

    if (workflows.docs.length === 0) {
      logger.warn({
        triggerSlug: slug
      }, 'No workflows found for custom trigger')
      return []
    }

    logger.info({
      triggerSlug: slug,
      workflowCount: workflows.docs.length
    }, 'Found workflows for custom trigger')

    // Create a minimal request if not provided
    const workflowReq = req || {
      context: {},
      headers: new Headers(),
      payload,
      user: user ? {
        id: user.id,
        collection: 'users',
        email: user.email
      } : undefined
    } as PayloadRequest

    // Create workflow executor
    const executor = new WorkflowExecutor(payload, logger)
    const queued = isQueueMode(payload)

    // Execute all matching workflows
    const results: TriggerResult[] = []

    for (const workflow of workflows.docs) {
      // Check if this workflow actually has the custom trigger
      const candidates = triggersOfType(workflow, slug)

      if (candidates.length === 0) {
        continue
      }

      // Reported instead of left out, so the caller can tell a workflow that
      // waits to be published from one that does not exist.
      if (isDraftWorkflow(workflow)) {
        logger.warn({
          triggerSlug: slug,
          workflowId: workflow.id.toString(),
          workflowName: workflow.name
        }, draftWorkflowMessage(workflow.id))
        results.push(skippedResult(workflow.id.toString(), workflow.name as string, 'draft'))
        continue
      }

      // Create execution context
      const context: ExecutionContext = {
        steps: {},
        trigger: {
          type: slug,
          data,
          triggeredAt: new Date().toISOString(),
          user: (user || workflowReq.user) ? {
            id: (user || workflowReq.user)?.id?.toString(),
            email: (user || workflowReq.user)?.email
          } : undefined
        }
      }

      // Decided now, also when the run itself waits for the caller's
      // transaction to commit: a hook evaluates its trigger's condition at
      // the moment it fires, too.
      const firedTrigger = await selectFiredTrigger(executor, workflow as PayloadWorkflow, candidates, context, workflowReq)
      if (!firedTrigger) {
        logger.debug({
          triggerSlug: slug,
          workflowId: workflow.id.toString(),
          workflowName: workflow.name
        }, 'Workflow skipped due to unmet trigger condition')
        results.push(skippedResult(workflow.id.toString(), workflow.name as string, 'condition'))
        continue
      }

      // A call made by a step, with the request the step was given, starts
      // a workflow from inside a run like a step's write does, and is held
      // to the same limits (see loop-guard.ts).
      const loopGuard = decideWorkflowStart(payload, getPluginConfig(payload), workflowReq, workflow as PayloadWorkflow, logger)
      if (!loopGuard.start) {
        results.push(skippedResult(workflow.id.toString(), workflow.name as string, loopGuard.reason))
        continue
      }

      const runWorkflow = async (runReq: PayloadRequest): Promise<TriggerResult> => {
        // Set once the run record exists, so a failed run still reports its id.
        let createdRunId: number | string | undefined
        try {
          logger.info({
            triggerSlug: slug,
            workflowId: workflow.id.toString(),
            workflowName: workflow.name
          }, 'Executing workflow with custom trigger')

          let discarded = false
          const runId = await executor.execute(workflow as PayloadWorkflow, context, runReq, firedTrigger, {
            depth: loopGuard.depth,
            onRunCreated: (id) => {
              createdRunId = id
            },
            onRunDiscarded: () => {
              discarded = true
            }
          })

          logger.info({
            triggerSlug: slug,
            workflowId: workflow.id.toString(),
            workflowName: workflow.name
          }, 'Workflow executed successfully')

          return {
            ...(discarded ? { discarded } : {}),
            runId: runId.toString(),
            status: 'triggered',
            workflowId: workflow.id.toString(),
            workflowName: workflow.name as string
          }
        } catch (error) {
          logger.error({
            error: error instanceof Error ? error.message : 'Unknown error',
            triggerSlug: slug,
            workflowId: workflow.id.toString(),
            workflowName: workflow.name
          }, 'Failed to execute workflow')

          return {
            error: error instanceof Error ? error.message : 'Unknown error',
            // An empty string when the workflow failed before its run existed,
            // as on every other result without a run.
            runId: createdRunId?.toString() ?? '',
            status: 'failed',
            workflowId: workflow.id.toString(),
            workflowName: workflow.name as string
          }
        }
      }

      // Inline steps cannot run inside the caller's open transaction (see
      // deferUntilCommitted), so the workflow then starts after its commit.
      // A queued run is only recorded here, and is meant to be stored or
      // rolled back together with the caller's other writes.
      if (queued) {
        results.push(await runWorkflow(workflowReq))
        continue
      }
      const deferral = await deferUntilCommitted(payload, req, runWorkflow)
      if (deferral.status === 'deferred') {
        results.push(deferredResult(deferral.completion, workflow.id.toString(), workflow.name as string))
      } else if (deferral.status === 'no-transaction') {
        results.push(await runWorkflow(workflowReq))
      } else {
        // The caller's transaction has ended, so the workflow can neither
        // wait for its commit nor assume the caller's changes are stored
        // (see transactionEndedMessage). Reported like a workflow that
        // failed before its run existed.
        const error = transactionEndedMessage(`Workflow ${workflow.id.toString()}`)
        logger.error({
          error,
          triggerSlug: slug,
          workflowId: workflow.id.toString(),
          workflowName: workflow.name
        }, 'Failed to execute workflow')
        results.push({
          error,
          runId: '',
          status: 'failed',
          workflowId: workflow.id.toString(),
          workflowName: workflow.name as string
        })
      }
    }

    return results

  } catch (error) {
    logger.error({
      error: error instanceof Error ? error.message : 'Unknown error',
      triggerSlug: slug
    }, 'Failed to trigger custom workflows')

    throw new Error(
      `Failed to trigger custom workflows: ${
        error instanceof Error ? error.message : 'Unknown error'
      }`
    )
  }
}

/**
 * Trigger a single workflow by ID with custom trigger data.
 *
 * Throws, without creating a run, when the workflow does not exist, has no
 * trigger of type `triggerSlug`, or is disabled (`enabled: false`), and when
 * `req` carries a database transaction that has already ended.
 *
 * A draft workflow (`_status: 'draft'`) is not started, because only
 * published workflows run: the call resolves to a result with
 * `status: 'skipped'`, `reason: 'draft'` and an empty `runId`, and nothing is
 * stored. A published workflow with a newer unpublished draft runs as it was
 * published.
 *
 * A trigger document's `condition` is evaluated against `trigger.data` (the
 * `data` argument), as it is for a hook trigger. When it is false the
 * workflow is not started and the call resolves to a result with
 * `status: 'skipped'`, `reason: 'condition'` and an empty `runId`; nothing is
 * stored. With several
 * trigger documents of type `triggerSlug`, the first one that has no
 * condition or a true one is fired.
 *
 * Once the `workflow-runs` record exists the call resolves instead of
 * throwing: with `status: 'triggered'` when the run succeeded (or, in queue
 * mode, was queued), or with `status: 'failed'`, the step's `error` and the
 * failed run's `runId` when a step failed.
 *
 * With a `req` that is part of an open database transaction (the `req` of a
 * collection hook on Postgres, for example) the run starts after that
 * transaction's commit and the call resolves right away to a deferred result
 * (see `TriggerResult.deferred`); its `completion` then follows the rules
 * above, rejecting where this call would have thrown.
 */
export async function triggerWorkflowById(
  payload: Payload,
  workflowId: string,
  triggerSlug: string,
  data?: Record<string, unknown>,
  req?: PayloadRequest
): Promise<TriggerResult> {
  const logger = getPluginLogger(payload)

  // Everything that can refuse the call before a run exists. These errors are
  // thrown to the caller, also when the run itself is deferred.
  const prepare = async () => {
    const workflow = await payload.findByID({
      id: workflowId,
      collection: 'workflows',
      depth: 2
    })

    if (!workflow) {
      throw new Error(`Workflow ${workflowId} not found`)
    }

    // Verify the workflow has the specified custom trigger
    const candidates = triggersOfType(workflow, triggerSlug)

    if (candidates.length === 0) {
      throw new Error(`Workflow ${workflowId} does not have trigger ${triggerSlug}`)
    }

    if (workflow.enabled === false) {
      throw new Error(`Workflow ${workflowId} is disabled`)
    }

    return { candidates, workflow }
  }

  let prepared: Awaited<ReturnType<typeof prepare>>
  try {
    prepared = await prepare()
  } catch (error) {
    logger.error({
      error: error instanceof Error ? error.message : 'Unknown error',
      runId: undefined,
      triggerSlug,
      workflowId
    }, 'Failed to trigger workflow by ID')
    throw error
  }
  const { candidates, workflow } = prepared

  // Create a minimal request if not provided
  const workflowReq = req || {
    context: {},
    headers: new Headers(),
    payload
  } as PayloadRequest

  // Create execution context
  const context: ExecutionContext = {
    steps: {},
    trigger: {
      type: triggerSlug,
      data: data || {},
      triggeredAt: new Date().toISOString()
    }
  }

  const executor = new WorkflowExecutor(payload, logger)
  const workflowIdText = workflow.id.toString()
  const name = workflow.name as string

  // Not thrown like the refusals above: a draft is an ordinary state of a
  // workflow that is being written, and the caller gets the same kind of
  // answer as for a trigger condition that is false.
  if (isDraftWorkflow(workflow)) {
    logger.warn({ triggerSlug, workflowId }, draftWorkflowMessage(workflowIdText))
    return skippedResult(workflowIdText, name, 'draft')
  }

  // Decided now, also when the run itself waits for the caller's transaction
  // to commit: a hook evaluates its trigger's condition at the moment it
  // fires, too.
  const firedTrigger = await selectFiredTrigger(executor, workflow as PayloadWorkflow, candidates, context, workflowReq)
  if (!firedTrigger) {
    logger.debug({
      triggerSlug,
      workflowId
    }, 'Workflow skipped due to unmet trigger condition')
    return skippedResult(workflowIdText, name, 'condition')
  }

  // A call made by a step, with the request the step was given, starts a
  // workflow from inside a run like a step's write does, and is held to the
  // same limits (see loop-guard.ts).
  const loopGuard = decideWorkflowStart(payload, getPluginConfig(payload), workflowReq, workflow as PayloadWorkflow, logger)
  if (!loopGuard.start) {
    return skippedResult(workflowIdText, name, loopGuard.reason)
  }

  const runWorkflow = async (runReq: PayloadRequest): Promise<TriggerResult> => {
    // Set once the run record exists, so a failed run still reports its id.
    let createdRunId: number | string | undefined
    try {
      let discarded = false
      const runId = await executor.execute(workflow as PayloadWorkflow, context, runReq, firedTrigger, {
        depth: loopGuard.depth,
        onRunCreated: (id) => {
          createdRunId = id
        },
        onRunDiscarded: () => {
          discarded = true
        }
      })

      return {
        ...(discarded ? { discarded } : {}),
        runId: runId.toString(),
        status: 'triggered',
        workflowId: workflowIdText,
        workflowName: name
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      logger.error({
        error: errorMessage,
        runId: createdRunId,
        triggerSlug,
        workflowId
      }, 'Failed to trigger workflow by ID')

      if (createdRunId === undefined) {
        throw error
      }

      return {
        error: errorMessage,
        runId: createdRunId.toString(),
        status: 'failed',
        workflowId: String(workflowId),
        workflowName: name
      }
    }
  }

  // Inline steps cannot run inside the caller's open transaction (see
  // deferUntilCommitted), so the workflow then starts after its commit. A
  // queued run is only recorded here, and is meant to be stored or rolled
  // back together with the caller's other writes.
  if (isQueueMode(payload)) {
    return await runWorkflow(workflowReq)
  }
  const deferral = await deferUntilCommitted(payload, req, runWorkflow)
  if (deferral.status === 'deferred') {
    return deferredResult(deferral.completion, workflowIdText, name)
  }
  if (deferral.status === 'transaction-ended') {
    // No run exists yet, so this is thrown like the other refusals above.
    const error = new Error(transactionEndedMessage(`Workflow ${workflowIdText}`))
    logger.error({
      error: error.message,
      runId: undefined,
      triggerSlug,
      workflowId
    }, 'Failed to trigger workflow by ID')
    throw error
  }
  return await runWorkflow(workflowReq)
}
