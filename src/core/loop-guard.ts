import type { Payload, PayloadRequest } from 'payload'

import type { WorkflowsPluginConfig } from '../plugin/config-types.js'

import { isolateRequest } from './run-as.js'
import { getSharedState } from './shared-state.js'

/**
 * Keeps workflows from starting each other without end.
 *
 * A step that writes a document fires the hooks of that document's
 * collection, and those hooks start workflows like any other write does. A
 * workflow that changes the collection it listens to would so start itself
 * again from its own step, and two workflows that change each other's
 * collections would keep each other going.
 *
 * To tell such a start from an ordinary one, every step runs with a request
 * whose `context` names the run the step belongs to (`WorkflowChain`).
 * Payload hands the context of a request to every hook of every operation
 * made with that request, so the trigger hook of a write made by a step finds
 * it there. Two rules use it:
 * - a workflow is not started by a step of its own run;
 * - a run started by a step is one level deeper than the step's run, and no
 *   run is started beyond `loopGuard.maxDepth` levels.
 *
 * The context only travels with the request. A custom step that calls the
 * Local API without the `req` it was given makes a write that looks like any
 * other, at depth 0, and neither rule sees it.
 */

/** Key in `req.context` under which a step's request carries its run's `WorkflowChain`. */
export const WORKFLOW_CHAIN_CONTEXT_KEY = 'automationWorkflowChain'

/** How many levels of workflows starting workflows are allowed when `loopGuard.maxDepth` is not set. */
export const DEFAULT_MAX_DEPTH = 5

/** The run a step belongs to, as far as the loop guard needs to know it. */
export interface WorkflowChain {
  /**
   * How many workflow runs led to this one: 0 for a run started by something
   * that is not a step (a user's change, a webhook, a schedule, a call from
   * code), 1 for a run started by a step of such a run, and so on.
   */
  depth: number
  workflowId: number | string
  workflowName?: string
}

/** The chain a request carries, or `undefined` for a request that does not come from a step. */
export const readWorkflowChain = (req: Pick<PayloadRequest, 'context'> | null | undefined): undefined | WorkflowChain => {
  const value = req?.context?.[WORKFLOW_CHAIN_CONTEXT_KEY] as Partial<WorkflowChain> | undefined
  if (
    !value || typeof value !== 'object' ||
    typeof value.depth !== 'number' || !Number.isFinite(value.depth) ||
    (typeof value.workflowId !== 'string' && typeof value.workflowId !== 'number')
  ) {
    return undefined
  }
  return value as WorkflowChain
}

/**
 * A view of `req` for a step of the run described by `chain`. The view has a
 * context object of its own: the request it is made from can be shared with
 * other runs (two workflows started by one change), and each run's steps must
 * name their own run.
 */
export const withWorkflowChain = (req: PayloadRequest, chain: WorkflowChain): PayloadRequest =>
  isolateRequest(req, {
    context: { ...(req.context ?? {}), [WORKFLOW_CHAIN_CONTEXT_KEY]: chain }
  })

/** A depth read from stored data (a job's input), or 0 when it is not a usable number. */
export const normalizeDepth = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0

// Workflows already warned about starting themselves, per Payload instance.
// The first refusal is worth a warning, because a workflow that relied on
// starting itself has stopped doing so; after that it is the normal course of
// a workflow that changes the documents it listens to, and a warning for
// every run would bury the log.
const selfTriggerWarned = getSharedState('loopGuardSelfWarned', () => new WeakMap<Payload, Set<string>>())

export type LoopGuardDecision =
  | { depth: number; start: true }
  | { reason: 'loop-depth' | 'loop-self'; start: false }

/**
 * Whether `workflow` may be started by an operation made with `req`, and at
 * which depth its run would be. Logs why when the answer is no.
 */
export const decideWorkflowStart = (
  payload: Payload,
  config: Pick<WorkflowsPluginConfig, 'loopGuard'>,
  req: Pick<PayloadRequest, 'context'> | null | undefined,
  workflow: { id: number | string; name?: null | string },
  logger: Pick<Payload['logger'], 'debug' | 'warn'>
): LoopGuardDecision => {
  const chain = readWorkflowChain(req)
  if (!chain) {
    return { depth: 0, start: true }
  }

  if (String(chain.workflowId) === String(workflow.id) && config.loopGuard?.allowSelfTrigger !== true) {
    let warned = selfTriggerWarned.get(payload)
    if (!warned) {
      warned = new Set()
      selfTriggerWarned.set(payload, warned)
    }
    const details = { depth: chain.depth, workflowId: workflow.id, workflowName: workflow.name }
    const message = 'Workflow not started: the change that would start it was made by one of its own steps'
    if (warned.has(String(workflow.id))) {
      logger.debug(details, message)
    } else {
      warned.add(String(workflow.id))
      logger.warn(details, `${message}. Set loopGuard.allowSelfTrigger to let workflows start themselves. Further occurrences for this workflow are logged at debug level`)
    }
    return { reason: 'loop-self', start: false }
  }

  const depth = chain.depth + 1
  const configured = config.loopGuard?.maxDepth
  const maxDepth = typeof configured === 'number' && Number.isInteger(configured) && configured >= 0
    ? configured
    : DEFAULT_MAX_DEPTH
  if (maxDepth > 0 && depth > maxDepth) {
    logger.warn({
      depth,
      maxDepth,
      startedByWorkflowId: chain.workflowId,
      startedByWorkflowName: chain.workflowName,
      workflowId: workflow.id,
      workflowName: workflow.name
    }, `Workflow "${workflow.name ?? String(workflow.id)}" not started: a step of workflow "${chain.workflowName ?? String(chain.workflowId)}" would start it at depth ${depth}, beyond loopGuard.maxDepth (${maxDepth})`)
    return { reason: 'loop-depth', start: false }
  }
  return { depth, start: true }
}
