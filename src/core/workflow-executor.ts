import type { Payload, PayloadRequest } from 'payload'

import { commitTransaction, initTransaction, killTransaction } from 'payload'

import {
  AtomicUpdateUnavailableError,
  claimUpdate,
  hasActiveTransaction,
  withoutTransaction
} from '@xtr-dev/payload-tx'

import {
  evaluateCondition as evalCondition,
  resolveStepInput as resolveInput,
  type ExpressionContext
} from './expression-engine.js'
import {
  applyStepOutputPolicy,
  applyTriggerPolicy,
  type EntityKind,
  getPolicyPlans,
  type PolicyCopies,
  type PolicyPlans,
  type PolicyScope
} from './field-policy.js'
import { collectExpressions, findRemovedPaths, shouldCheck, shouldWarn } from './policy-warnings.js'
import {
  applyUserAccessToTrigger,
  describeRunAs,
  normalizeRunAsMode,
  type ResolvedRunAs,
  resolveRunAs,
  toRunAsUserRef,
  toStoredRunUser
} from './run-as.js'
import { redactCredentials, REDACTED } from './credential-redaction.js'
import { canReceiveStepInput, expectStepOutput, releaseStepOutput } from './step-output-capture.js'
import {getPluginConfig} from "../plugin/get-plugin-config.js";
import {WorkflowsPluginConfig} from "../plugin/config-types.js";
import { describeError } from '../utils/describe-error.js'
import { resolveDocumentIdInput } from '../steps/document-id.js'
import { draftWorkflowMessage, isDraftWorkflow } from './workflow-status.js'
import { cancelledInThisProcess, registerCancellableRun } from './cancel-workflow-run.js'
import { normalizeDepth, type WorkflowChain, withWorkflowChain } from './loop-guard.js'

/**
 * Type for workflow data from the refactored collection
 */
export type PayloadWorkflow = {
  id: number | string
  name: string
  description?: string | null
  enabled?: boolean
  triggers?: Array<any> | null
  steps?: Array<{
    id?: string
    step: any
    slug: string
    stepName?: string | null
    inputOverrides?: Record<string, unknown> | null
    condition?: string | null
    dependencies?: Array<{ slug: string }> | null
  }> | null
  errorHandling?: 'stop' | 'continue' | 'retry' | null
  maxRetries?: number | null
  retryDelay?: number | null
  timeout?: number | null
  /**
   * JSONata expression deciding whether a finished run is deleted instead of
   * kept in `workflow-runs` (see `WorkflowExecutor.shouldDiscardRun`).
   */
  discardRunWhen?: string | null
  /**
   * Whose access the steps act with: `'author'`, `'trigger-user'` or
   * `'system'`. Missing on workflows saved before the setting existed, which
   * run as `'system'` (see run-as.ts).
   */
  runAs?: string | null
  /** The user who last saved the workflow, as `{ relationTo, value }`. */
  runAsAuthor?: unknown
  [key: string]: unknown
}

/**
 * Type for a resolved workflow step (with base step data merged)
 */
export type ResolvedStep = {
  stepIndex: number
  slug: string
  stepId: string | number
  stepName: string
  stepType: string
  config: Record<string, unknown>
  condition?: string | null
  dependencies: string[]
  /**
   * How often a failed attempt of this step is retried (0 = never), after
   * {@link resolveRetryPolicy} combined the step's and the workflow's settings.
   */
  maxRetries: number
  /** Milliseconds to wait before each retry. */
  retryDelay: number
}

/** Retries and delay used when retrying is switched on but the number field is empty. */
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_RETRY_DELAY_MS = 1000

/**
 * Default for `execution.maxInProcessRetryDelay`: in queue mode, a retry delay
 * longer than this is not slept through inside the job but handed back to the
 * jobs queue (see `WorkflowExecutor.suspendForRetry`).
 */
const DEFAULT_MAX_IN_PROCESS_RETRY_DELAY_MS = 5000

/**
 * Longest delay a Node.js timer supports (2^31 - 1 ms, about 24.8 days).
 * `setTimeout` with a larger value fires immediately instead.
 */
const MAX_TIMER_MS = 2_147_483_647

const nonNegativeInteger = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback

/**
 * The retry policy that applies to one step.
 *
 * - A step with `retryOnFailure` uses its own `maxRetries` and `retryDelay`
 *   (3 and 1000 ms when empty), whatever the workflow's `errorHandling` is.
 *   Its `maxRetries: 0` therefore switches retries off for that step.
 * - Any other step is retried only when the workflow's `errorHandling` is
 *   `'retry'`, with the workflow's `maxRetries` and `retryDelay`.
 * - Otherwise the step is not retried.
 *
 * @internal Exported for the tests; no other module imports it.
 */
export const resolveRetryPolicy = (
  step: { maxRetries?: null | number; retryDelay?: null | number; retryOnFailure?: boolean | null },
  workflow: { errorHandling?: null | string; maxRetries?: null | number; retryDelay?: null | number }
): { maxRetries: number; retryDelay: number } => {
  const source = step.retryOnFailure === true ? step : workflow.errorHandling === 'retry' ? workflow : undefined
  if (!source) {
    return { maxRetries: 0, retryDelay: 0 }
  }
  return {
    maxRetries: nonNegativeInteger(source.maxRetries, DEFAULT_MAX_RETRIES),
    retryDelay: nonNegativeInteger(source.retryDelay, DEFAULT_RETRY_DELAY_MS)
  }
}

/** Stored on a step that did not run, or was not retried, because its run was cancelled. */
const CANCELLED_REASON = 'Workflow run cancelled'

/** Thrown inside the executor when a run exceeds its workflow's `timeout`. */
class WorkflowTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`Workflow timed out after ${timeoutMs} ms`)
    this.name = 'WorkflowTimeoutError'
  }
}

/**
 * State shared by everything that works on one call of `runSteps`.
 */
interface RunState {
  /** Aborted when the run closes, which cuts retry waits short. */
  abort: AbortController
  /**
   * Whether a retry wait longer than `maxInProcessRetryDelay` may be handed
   * to the jobs queue. Only true for runs executed by the queued-run job.
   */
  canDefer: boolean
  /**
   * True once `cancelWorkflowRun` cancelled the run from this process. Unlike
   * `closed` it lets the steps that are executing finish and record their
   * result; it only keeps anything new from starting: an attempt, a retry, a
   * later batch. A run cancelled from another process never gets this flag
   * and is noticed at its next write instead (see `writeUnlessCancelled`).
   */
  cancelled: boolean
  /**
   * What every step's request says about this run, so that a workflow
   * started by a step's write knows where it comes from (see loop-guard.ts).
   */
  chain: WorkflowChain
  /**
   * True once the run's outcome is final while steps may still be in flight:
   * it timed out, or a step failed and the run stopped. A step that finishes
   * after that must not record anything, start a retry or touch the context.
   */
  closed: boolean
  /** Steps currently executing, by step index. Used to fail them on timeout. */
  inFlight: Map<number, { jobId?: number | string; result: StepResult; step: ResolvedStep }>
  /** Log entries about retries, appended to the run's `logs` when it is saved. */
  logs: Array<{ level: 'error' | 'info' | 'warn'; message: string; timestamp: string }>
  maxInProcessRetryDelay: number
  /** Who the run's steps act as, handed to every step's task handler. */
  runAs: ResolvedRunAs
}

/** Attempt bookkeeping of a step whose retry was handed to the jobs queue. */
interface StepResume {
  attempts: number
  lastError?: string
  /** Epoch milliseconds before which the next attempt must not start. */
  notBefore?: number
  startedAt?: string
}

/**
 * Resolves after `ms`, or as soon as `signal` aborts. The timer is cleared on
 * abort so a closed run leaves nothing behind that keeps the process alive.
 */
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })

export interface ExecutionContext {
  steps: Record<string, any>
  trigger: Record<string, any>
}

export interface StepResult {
  step?: string | number
  slug: string
  stepName: string
  stepIndex: number
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped'
  startedAt?: string
  completedAt?: string
  duration?: number
  input?: Record<string, unknown>
  output?: Record<string, unknown>
  error?: string
  /** Attempts started so far: 1 for a step that ran once, 0 for one that never ran. */
  attempts?: number
  /** Retries made, i.e. `attempts - 1`. */
  retryCount?: number
  /**
   * Error of the most recent failed attempt. Kept when a later attempt
   * succeeds, so the run shows why the step had to be retried.
   */
  lastError?: string
  /**
   * Set on a `pending` step whose retry was handed to the jobs queue: the
   * time the next attempt is due. Cleared once the step finishes.
   */
  nextRetryAt?: null | string
}

/**
 * Workflow context stored on jobs created by workflow execution.
 * Uses relationship IDs that link to the respective collections.
 */
export interface WorkflowJobMeta {
  automationWorkflowId: string | number
  automationWorkflowRunId: string | number
  automationTriggerId?: string | number
}

/**
 * Auth secrets, never stored on a run and never passed into a step's input,
 * whatever the plugin options and wherever they appear. On auth collections
 * `previousDoc` is read with hidden fields, so it carries the password hash,
 * salt, reset and verification tokens and API keys.
 */
const AUTH_SECRET_KEYS = new Set([
  '_verificationToken',
  'apiKey',
  'apiKeyIndex',
  'hash',
  'password',
  'resetPasswordExpiration',
  'resetPasswordToken',
  'salt',
])

/** Whether `value` is an object written out as `{ … }`, not an array or a class instance. */
const isLiteralObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Whether a cleaned step input still holds a key from AUTH_SECRET_KEYS, at
 * any depth. After cleaning that is only the case for keys the step's own
 * configuration spells out, so it tells whether the step's handler needs
 * another input than the one that is stored. An object is looked at once,
 * so an input that contains itself does not keep the search going.
 */
const containsAuthSecretKey = (value: unknown, seen = new WeakSet<object>()): boolean => {
  if (value === null || typeof value !== 'object' || seen.has(value)) {
    return false
  }
  seen.add(value)
  if (Array.isArray(value)) {
    return value.some((item) => containsAuthSecretKey(item, seen))
  }
  if (!isLiteralObject(value)) {
    return false
  }
  return Object.entries(value).some(([key, child]) => AUTH_SECRET_KEYS.has(key) || containsAuthSecretKey(child, seen))
}

/**
 * Session tokens passed in hook arguments (afterLogin and afterRefresh
 * `token`, afterMe `response.token`). Dropped from stored trigger snapshots
 * outside the document; a document's own `token` field (an invite code, say)
 * is content that workflows may rely on.
 */
const SESSION_TOKEN_KEYS = new Set(['refreshToken', 'token'])

/**
 * Keys holding the document a hook acts on. `user` fields inside them are
 * document content, not the acting user, so `stripUserData` keeps them.
 */
const DOCUMENT_KEYS = new Set(['data', 'doc', 'originalDoc', 'previousDoc'])

/**
 * Slug of the job task that runs a queued workflow run's steps when the
 * plugin is configured with `execution: { mode: 'queue' }`.
 */
export const WORKFLOW_RUN_TASK_SLUG = 'automation-workflow-run'

/**
 * A step result from an earlier run, as stored in `workflow-runs.stepResults`.
 * `step` may be the related step's id or the populated step document.
 */
export interface PreviousStepResult {
  attempts?: null | number
  completedAt?: null | string
  duration?: null | number
  error?: null | string
  lastError?: null | string
  nextRetryAt?: null | string
  startedAt?: null | string
  input?: null | Record<string, unknown>
  output?: null | Record<string, unknown>
  /** Missing on results stored before `stepResults.slug` existed. */
  slug?: null | string
  status?: null | string
  step?: null | number | string | { id: number | string }
  stepIndex?: null | number
  stepName?: null | string
}

export interface ExecuteOptions {
  /**
   * Called with the new run's id as soon as the `workflow-runs` record
   * exists, before any step runs. Lets a caller find the run even when
   * `execute` later throws because a step failed.
   */
  onRunCreated?: (workflowRunId: number | string) => void

  /**
   * Called with the run's id when the workflow's `discardRunWhen` expression
   * was true and the finished run was deleted from `workflow-runs`. The id
   * `execute` returns then no longer refers to a stored document. Not called
   * for a run that was only queued (`execution.mode: 'queue'`): whether that
   * run is discarded is decided later, when a job runner has run its steps.
   */
  onRunDiscarded?: (workflowRunId: number | string) => void

  /**
   * Keep the run in `workflow-runs` even when the workflow's
   * `discardRunWhen` expression is true. For callers that need the stored
   * run afterwards; `retryWorkflowRun` uses it to return the new run.
   */
  keepRun?: boolean

  /**
   * Step results of an earlier run of the same workflow. A step whose earlier
   * result succeeded, at the same position, referencing the same
   * `automation-steps` document and (when the result has one) under the same
   * slug, is not run again: its stored input and output
   * are copied into this run and into `steps.<slug>` (and the step name alias) for later expressions.
   */
  reuseSucceededSteps?: PreviousStepResult[]

  /**
   * Run the steps now even when the plugin is configured with
   * `execution.mode: 'queue'`. `retryWorkflowRun` uses this so a retry
   * returns a finished run instead of one stuck in `pending`.
   */
  inline?: boolean

  /**
   * How many workflow runs led to this one (see `WorkflowChain.depth`).
   * The trigger hook passes what `decideWorkflowStart` returned. Defaults to
   * 0: a run that no step started.
   */
  depth?: number

  /** Message of the run's first log entry. Defaults to "Workflow execution started". */
  startMessage?: string

  /**
   * The context's trigger was read from a stored run instead of built from
   * live hook arguments. The whole field policy is then applied to it before
   * anything reads it, which also covers a run stored before the policy was
   * configured. `retryWorkflowRun` sets this.
   */
  triggerFromStoredRun?: boolean

  /**
   * The run this one repeats. Under `trigger-user` the new run acts as the
   * user recorded on that run rather than as the user of the request that
   * asked for the repeat. `retryWorkflowRun` sets this.
   */
  runAsFromRun?: { runAs?: unknown; runAsUser?: unknown }
}

const relationId = (value: PreviousStepResult['step']): number | string | undefined => {
  if (value === null || value === undefined) {
    return undefined
  }
  return typeof value === 'object' ? value.id : value
}

export class WorkflowExecutor {
  private config: WorkflowsPluginConfig<string, string>;
  // Which step owns each key of `context.steps`. Kept on the executor rather
  // than in process-wide shared state because an execution context never
  // leaves the executor (and so the copy of this module) that created it.
  private stepContextOwners = new WeakMap<ExecutionContext, Map<string, string>>()
  // Cleaned copies of the trigger's documents (see the field policy), by the
  // original object. Step data is checked against it, so a document that an
  // expression copied whole into a step input is replaced by its copy.
  private redactedCopies: PolicyCopies = new WeakMap()
  // The cleaned version of each trigger context this executor has stored.
  private redactedTriggers = new WeakMap<object, Record<string, unknown>>()
  // Contexts whose trigger came from a stored run (queued and retried runs)
  // and so already had the whole policy applied, unlike a live hook trigger.
  private storedTriggerContexts = new WeakSet<ExecutionContext>()
  // Who the run of each context acts as, once `prepareRunAs` has decided it.
  private runAsByContext = new WeakMap<ExecutionContext, ResolvedRunAs>()

  constructor(
    private payload: Payload,
    private logger: Payload['logger']
  ) {
    this.config = getPluginConfig(payload)
  }

  /**
   * Record a step's state in the expression context under both its slug and its
   * display name. Slug is the stable identifier everywhere else in the plugin —
   * dependencies resolve by slug in resolveExecutionOrder — but output references
   * used to be keyed by name only, so `{{steps.<slug>.output}}` silently resolved
   * to nothing while `dependencies: ['<slug>']` worked. The name stays as a key
   * so workflows written against it keep resolving.
   */
  private setStepContext(
    context: ExecutionContext,
    step: ResolvedStep,
    entry: Record<string, unknown>
  ): void {
    let owners = this.stepContextOwners.get(context)
    if (!owners) {
      owners = new Map<string, string>()
      this.stepContextOwners.set(context, owners)
    }

    context.steps[step.slug] = entry
    owners.set(step.slug, step.slug)

    if (step.stepName && step.stepName !== step.slug) {
      const existingSlug = owners.get(step.stepName)
      if (existingSlug && existingSlug !== step.slug) {
        this.logger.warn({
          contextKey: step.stepName,
          existingSlug,
          stepSlug: step.slug
        }, 'Skipping step name context alias because it collides with another step slug')
        return
      }

      context.steps[step.stepName] = entry
      owners.set(step.stepName, step.slug)
    }
  }

  /**
   * Claim every step's own slug as its context-key owner before any batch runs.
   * Batches execute concurrently (see `execute`), and a step only calls
   * setStepContext for the first time partway through its own execution — so
   * without this, a step whose display name equals another step's not-yet-run
   * slug could transiently win that key and have a third step's expression
   * silently resolve against the wrong step's data. All slugs are known from
   * `resolvedSteps` before batch execution begins, so they can all be claimed
   * upfront instead of racing to claim themselves at execution time.
   */
  private seedStepContextOwners(context: ExecutionContext, steps: ResolvedStep[]): void {
    let owners = this.stepContextOwners.get(context)
    if (!owners) {
      owners = new Map<string, string>()
      this.stepContextOwners.set(context, owners)
    }

    for (const step of steps) {
      owners.set(step.slug, step.slug)
    }
  }

  /**
   * Resolve workflow steps by loading base step configurations and merging with overrides
   */
  private async resolveWorkflowSteps(workflow: PayloadWorkflow): Promise<ResolvedStep[]> {
    const resolvedSteps: ResolvedStep[] = []

    if (!workflow.steps || workflow.steps.length === 0) {
      return resolvedSteps
    }

    for (let i = 0; i < workflow.steps.length; i++) {
      const workflowStep = workflow.steps[i]

      let baseStep: any
      if (typeof workflowStep.step === 'object' && workflowStep.step !== null) {
        baseStep = workflowStep.step
      } else {
        try {
          baseStep = await this.payload.findByID({
            collection: 'automation-steps',
            id: workflowStep.step,
            depth: 0
          })
        } catch (error) {
          this.logger.error({
            stepId: workflowStep.step,
            stepIndex: i,
            error: error instanceof Error ? error.message : 'Unknown error'
          }, 'Failed to load step configuration')
          throw new Error(`Failed to load step ${workflowStep.step}: ${error instanceof Error ? error.message : 'Unknown error'}`)
        }
      }

      const baseConfig = (baseStep.config as Record<string, unknown>) || {}
      const overrides = (workflowStep.inputOverrides as Record<string, unknown>) || {}
      const mergedConfig = { ...baseConfig, ...overrides }

      const dependencies = (workflowStep.dependencies || []).map(d => d.slug)

      resolvedSteps.push({
        stepIndex: i,
        slug: workflowStep.slug,
        stepId: baseStep.id,
        stepName: workflowStep.stepName || baseStep.name || `step-${i}`,
        stepType: baseStep.type as string,
        config: mergedConfig,
        condition: workflowStep.condition,
        dependencies,
        ...resolveRetryPolicy(baseStep, workflow)
      })
    }

    return resolvedSteps
  }

  /**
   * Resolve step execution order based on dependencies
   */
  private resolveExecutionOrder(steps: ResolvedStep[]): ResolvedStep[][] {
    // Create a map from slug to step for lookups
    const stepBySlug = new Map<string, ResolvedStep>()
    for (const step of steps) {
      stepBySlug.set(step.slug, step)
    }

    // Validate all dependencies exist
    for (const step of steps) {
      for (const depSlug of step.dependencies) {
        if (!stepBySlug.has(depSlug)) {
          throw new Error(`Step "${step.slug}" depends on non-existent step "${depSlug}"`)
        }
      }
    }

    const indegree = new Map<string, number>()
    const dependents = new Map<string, string[]>()

    for (const step of steps) {
      indegree.set(step.slug, step.dependencies.length)
      dependents.set(step.slug, [])
    }

    for (const step of steps) {
      for (const depSlug of step.dependencies) {
        const deps = dependents.get(depSlug) || []
        deps.push(step.slug)
        dependents.set(depSlug, deps)
      }
    }

    const executionBatches: ResolvedStep[][] = []
    const processed = new Set<string>()

    while (processed.size < steps.length) {
      const currentBatch: ResolvedStep[] = []

      for (const step of steps) {
        if (!processed.has(step.slug) && indegree.get(step.slug) === 0) {
          currentBatch.push(step)
        }
      }

      if (currentBatch.length === 0) {
        throw new Error('Circular dependency detected in workflow steps')
      }

      executionBatches.push(currentBatch)

      for (const step of currentBatch) {
        processed.add(step.slug)
        for (const depSlug of dependents.get(step.slug) || []) {
          indegree.set(depSlug, (indegree.get(depSlug) || 1) - 1)
        }
      }
    }

    return executionBatches
  }

  /**
   * Execute a single workflow step, retrying failed attempts according to the
   * step's retry policy (see {@link resolveRetryPolicy}).
   *
   * Never throws for a failing step. The returned result has status:
   * - `succeeded`, `skipped` (condition not met) or `failed` (the last allowed
   *   attempt failed): the step is finished.
   * - `pending` with `nextRetryAt`: an attempt failed and the wait before the
   *   next one is longer than the run may sleep in-process, so the caller has
   *   to suspend the run (see `suspendForRetry`).
   *
   * Once `run.closed` is set the return value is meaningless and nothing is
   * written to the context any more: the run has already been recorded.
   */
  private async executeStep(
    workflow: PayloadWorkflow,
    step: ResolvedStep,
    context: ExecutionContext,
    req: PayloadRequest,
    jobMeta: WorkflowJobMeta,
    run: RunState,
    resume?: StepResume
  ): Promise<StepResult> {
    const result: StepResult = {
      step: step.stepId,
      slug: step.slug,
      stepName: step.stepName,
      stepIndex: step.stepIndex,
      status: 'running',
      startedAt: resume?.startedAt ?? new Date().toISOString(),
      attempts: resume?.attempts ?? 0,
      retryCount: Math.max(0, (resume?.attempts ?? 0) - 1),
      lastError: resume?.lastError,
      nextRetryAt: null
    }

    this.logger.info({
      stepName: step.stepName,
      stepType: step.stepType,
      stepIndex: step.stepIndex
    }, 'Executing step')

    this.warnAboutRemovedFields(
      workflow,
      `step "${step.slug}"`,
      () => [...(step.condition ? [step.condition] : []), ...collectExpressions(step.config)],
      context,
      run
    )

    // A resumed step already passed its condition before its first attempt.
    if (step.condition && !resume) {
      const conditionMet = await this.evaluateCondition(step.condition, context)
      if (run.closed) {
        return result
      }
      if (!conditionMet) {
        this.logger.info({
          stepName: step.stepName,
          condition: step.condition
        }, 'Step condition not met, skipping')

        result.status = 'skipped'
        result.completedAt = new Date().toISOString()
        result.output = { reason: 'Condition not met', skipped: true }

        this.setStepContext(context, step, {
          state: 'skipped',
          output: result.output
        })

        return result
      }
    }

    // Resolve input using JSONata expressions. An expression that fails
    // fails the step before its first attempt: the step must not run with
    // the unevaluated `{{ }}` text as its input. There is no input to
    // record, and the retry policy does not apply, because the same
    // expression on the same context fails the same way again.
    let rawInput: Record<string, unknown>
    try {
      rawInput = await this.resolveStepInput(step.config, this.stepInputContext(context))
      // The `id` of a document step is reduced to the ID here, where the
      // configuration is at hand: an `id` that was configured and came out
      // empty must fail the step instead of letting it act on other
      // documents (see `resolveDocumentIdInput`).
      rawInput = resolveDocumentIdInput(step.stepType, step.config, rawInput)
    } catch (error) {
      if (run.closed) {
        return result
      }
      const errorMessage = describeError(error)
      result.status = 'failed'
      result.error = errorMessage
      result.lastError = errorMessage
      result.completedAt = new Date().toISOString()
      result.duration = new Date(result.completedAt).getTime() - new Date(result.startedAt!).getTime()
      this.setStepContext(context, step, { state: 'failed', error: errorMessage })
      this.logger.error({ stepName: step.stepName, error: errorMessage }, 'Step input could not be resolved')
      return result
    }
    // The copy the step's handler works with: the input with the
    // secret-named values the author wrote into the step's configuration
    // (see `sanitizeStepData`) and with its credentials.
    const handlerInput = this.sanitizeStepData(rawInput, { config: step.config, secrets: 'keep' })
    // The copy that is stored and shown: on the run and in the context of
    // later steps. It has a placeholder where the configuration holds a
    // secret-named value and where the input holds a credential (see
    // credential-redaction.ts).
    const withoutSecrets = this.sanitizeStepData(rawInput, { config: step.config, secrets: 'redact' })
    const resolvedInput = redactCredentials(withoutSecrets)
    // What goes on the step's job in `payload-jobs`. A handler the plugin
    // wrapped is handed `handlerInput` in memory, so its job gets the stored
    // copy. Any other handler reads its input from the job and would send a
    // placeholder as if it were the credential, so its job keeps the input
    // as it was before placeholders existed: without the secret-named keys,
    // with everything else as resolved.
    const handedOver = canReceiveStepInput(this.payload, step.stepType)
    const jobInput = handedOver ? resolvedInput : this.sanitizeStepData(rawInput)
    // The handler only needs an input of its own when the job's differs.
    const authoredInput = handedOver && (resolvedInput !== withoutSecrets || containsAuthSecretKey(handlerInput))
      ? handlerInput
      : undefined
    if (run.closed) {
      return result
    }
    result.input = resolvedInput

    this.setStepContext(context, step, {
      state: 'running',
      input: resolvedInput
    })

    const tracker: { jobId?: number | string; result: StepResult; step: ResolvedStep } = { result, step }
    run.inFlight.set(step.stepIndex, tracker)
    const maxAttempts = step.maxRetries + 1
    let notBefore = resume?.notBefore

    try {
      for (;;) {
        // Wait until the retry is due. Looping covers delays longer than one
        // timer can hold (see MAX_TIMER_MS).
        while (notBefore !== undefined && !run.cancelled) {
          const wait = notBefore - Date.now()
          if (wait <= 0) {
            notBefore = undefined
            break
          }
          if (run.canDefer && wait > run.maxInProcessRetryDelay) {
            result.status = 'pending'
            result.nextRetryAt = new Date(notBefore).toISOString()
            this.setStepContext(context, step, { state: 'pending', input: resolvedInput })
            return result
          }
          await sleep(Math.min(wait, MAX_TIMER_MS), run.abort.signal)
          if (run.closed) {
            return result
          }
        }

        if (run.cancelled) {
          // The run was cancelled before this attempt started, so it does not
          // start. A step that already failed an attempt keeps that failure;
          // a step that never ran is recorded as skipped.
          result.completedAt = new Date().toISOString()
          result.nextRetryAt = null
          if ((result.attempts ?? 0) > 0) {
            result.status = 'failed'
            result.error = result.lastError ?? CANCELLED_REASON
            result.duration = new Date(result.completedAt).getTime() - new Date(result.startedAt!).getTime()
            this.setStepContext(context, step, { state: 'failed', input: resolvedInput, error: result.error })
          } else {
            result.status = 'skipped'
            result.output = { reason: CANCELLED_REASON, skipped: true }
            this.setStepContext(context, step, { state: 'skipped', output: result.output })
          }
          return result
        }

        result.attempts = (result.attempts ?? 0) + 1
        result.retryCount = result.attempts - 1

        try {
          const output = await this.runStepAttempt(step, jobInput, req, jobMeta, tracker, run.runAs, authoredInput)
          if (run.closed) {
            return result
          }

          result.status = 'succeeded'
          // The wrapped task handler has already applied the field policy to
          // the output (see step-output-capture.ts); this covers a handler
          // the plugin could not wrap. The cleaned output is also what later
          // steps see as `steps.<slug>.output`.
          result.output = applyStepOutputPolicy(
            this.policyPlans('stored'),
            resolvedInput,
            this.sanitizeStepData(output)
          )
          result.completedAt = new Date().toISOString()
          result.duration = new Date(result.completedAt).getTime() - new Date(result.startedAt!).getTime()

          this.setStepContext(context, step, {
            state: 'succeeded',
            input: resolvedInput,
            output: result.output
          })

          this.logger.info({
            attempts: result.attempts,
            stepName: step.stepName,
            duration: result.duration
          }, 'Step completed successfully')

          return result
        } catch (error) {
          if (run.closed) {
            return result
          }
          const errorMessage = error instanceof Error ? error.message : 'Unknown error'
          result.lastError = errorMessage

          // A cancelled run does not retry: the failed attempt is the step's result.
          if (result.attempts >= maxAttempts || run.cancelled) {
            result.status = 'failed'
            result.error = errorMessage
            result.completedAt = new Date().toISOString()
            result.duration = new Date(result.completedAt).getTime() - new Date(result.startedAt!).getTime()

            this.setStepContext(context, step, {
              state: 'failed',
              input: resolvedInput,
              error: errorMessage
            })

            this.logger.error({
              attempts: result.attempts,
              stepName: step.stepName,
              error: errorMessage
            }, 'Step execution failed')

            return result
          }

          notBefore = Date.now() + step.retryDelay
          const message = `Step "${step.stepName}" failed on attempt ${result.attempts} of ${maxAttempts}: ${errorMessage}. Retrying in ${step.retryDelay} ms`
          run.logs.push({ level: 'warn', message, timestamp: new Date().toISOString() })
          this.logger.warn({
            attempt: result.attempts,
            maxAttempts,
            retryDelay: step.retryDelay,
            stepName: step.stepName,
            error: errorMessage
          }, 'Step attempt failed, retrying')
        }
      }
    } finally {
      // After a timeout `runSteps` reads the in-flight entries to fail them,
      // so a closed run keeps them.
      if (!run.closed) {
        run.inFlight.delete(step.stepIndex)
      }
    }
  }

  /**
   * Run one attempt of a step as its own Payload job and return the task's
   * output. Throws with the task's error message when the attempt fails.
   *
   * Every attempt is a new job rather than a retry of the same job: a job
   * queued for a single task takes its retry count from the task's static
   * config, while a step's retry policy is data on the step and workflow
   * documents. A new job per attempt also keeps one `payload-jobs` record
   * (with the automation fields) per attempt.
   *
   * The job is queued with `jobInput`. `authoredInput`, when given, is what
   * the handler receives instead: the same input including the values that
   * are never stored. It is handed over in memory, which only works for a
   * handler the plugin wrapped (see step-output-capture.ts).
   */
  private async runStepAttempt(
    step: ResolvedStep,
    jobInput: Record<string, unknown>,
    req: PayloadRequest,
    jobMeta: WorkflowJobMeta,
    tracker: { jobId?: number | string },
    runAs: ResolvedRunAs,
    authoredInput?: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const job = await this.payload.jobs.queue({
      input: jobInput,
      req,
      task: step.stepType,
    })
    tracker.jobId = job.id

    if (this.config.debug) {
      this.logger.info(job, `Queued job for step '${step.stepName}'`)
    }

    // Update the job with automation context fields
    // This allows tracking which workflow run triggered this job
    await this.payload.update({
      collection: 'payload-jobs',
      id: job.id,
      data: {
        automationWorkflow: jobMeta.automationWorkflowId,
        automationWorkflowRun: jobMeta.automationWorkflowRunId,
        automationTrigger: jobMeta.automationTriggerId,
        automationStepName: step.stepName,
      },
      req,
    })

    // Payload's job runner only reports a status, and with its default
    // jobs.deleteJobOnComplete it deletes the job (and the output logged in
    // it) before runByID returns. The wrapped task handler hands the output
    // over through this slot instead. The slot also tells the wrapper who
    // the step acts as, which it passes on to the handler, and carries the
    // input the handler is to receive when that is more than the job stores.
    const outputSlot = expectStepOutput(this.payload, job.id, runAs, authoredInput)
    let runResult: unknown
    try {
      runResult = await this.payload.jobs.runByID({
        id: job.id,
        req
      })
    } finally {
      releaseStepOutput(this.payload, job.id, outputSlot)
    }

    if (this.config.debug) {
      this.logger.info(runResult, `Run result for step '${step.stepName}'`)
    }

    // Check the job status from the run result
    // runByID returns { jobStatus: { [jobId]: { status: 'success' | 'error' | ... } }, ... }
    const jobStatus = (runResult as any)?.jobStatus?.[job.id]

    if (jobStatus?.status === 'success') {
      let output: Record<string, unknown> = outputSlot.output ?? {}
      if (!outputSlot.captured) {
        // The handler was not wrapped (a task with a module-path handler, or
        // one added to the config after this plugin ran). Read the output
        // from the job, which only works if the job has not been deleted.
        try {
          const completedJob = await this.payload.findByID({
            id: job.id,
            collection: 'payload-jobs',
            req
          })
          const taskStatus = completedJob.taskStatus?.[completedJob.taskSlug]?.[completedJob.totalTried]
          output = taskStatus?.output || {}
        } catch {
          this.logger.warn(
            { stepName: step.stepName, stepType: step.stepType },
            'Step output unavailable: the job was deleted on completion and the task handler is not a function the plugin could wrap'
          )
        }
      }
      return output
    }

    // Job failed - try to get error details from the job
    let errorMessage = 'Task failed'
    try {
      const completedJob = await this.payload.findByID({
        id: job.id,
        collection: 'payload-jobs',
        req
      })
      const taskStatus = completedJob.taskStatus?.[completedJob.taskSlug]?.[completedJob.totalTried]
      if (completedJob.log && completedJob.log.length > 0) {
        const latestLog = completedJob.log[completedJob.log.length - 1]
        errorMessage = latestLog.error?.message || latestLog.error || errorMessage
      }
      if (taskStatus?.output?.errorMessage) {
        errorMessage = taskStatus.output.errorMessage
      }
    } catch {
      // Job may have been deleted - use the job status from run result
      errorMessage = `Task failed with status: ${jobStatus?.status || 'unknown'}`
    }

    if (jobStatus?.status === 'error') {
      // The task has Payload-level `retries` left, so Payload kept the job
      // queued for the host's job runner. The executor has already counted
      // this attempt as failed and decides about retries itself; without
      // cancelling, the task would run again later outside the workflow run.
      await this.cancelJob(job.id, req)
    }

    throw new Error(errorMessage)
  }

  /**
   * Mark a step's job as cancelled so no job runner picks it up (again).
   * Best effort: this cannot interrupt a task handler that is already running.
   */
  private async cancelJob(jobId: number | string, req: PayloadRequest): Promise<void> {
    try {
      await this.payload.jobs.cancelByID({ id: jobId, req })
    } catch (error) {
      this.logger.warn({
        jobId,
        error: error instanceof Error ? error.message : 'Unknown error'
      }, 'Could not cancel step job')
    }
  }

  /**
   * Resolve a step's input: evaluate the expressions in its configuration.
   * Throws a `StepInputExpressionError` when one of them fails or exceeds
   * the time limit; `executeStep` records that as a failed step.
   */
  private async resolveStepInput(
    config: Record<string, unknown>,
    context: ExecutionContext
  ): Promise<Record<string, unknown>> {
    return await resolveInput(config, context as ExpressionContext, { timeout: 5000 })
  }

  /**
   * Evaluate a condition using JSONata
   */
  public async evaluateCondition(condition: string, context: ExecutionContext): Promise<boolean> {
    try {
      return await evalCondition(condition, context as ExpressionContext, { timeout: 5000 })
    } catch (error) {
      this.logger.warn({
        condition,
        error: error instanceof Error ? error.message : 'Unknown error'
      }, 'Failed to evaluate condition')
      return false
    }
  }

  /**
   * The context step input expressions are evaluated against. With
   * `stripUserData`, the acting user is hidden from them: `trigger.user`,
   * `trigger.req.user`, `trigger.response.user` and `trigger.result.user`
   * read as undefined, so no expression can copy the user (or its fields)
   * into a step input, the run record or `payload-jobs`. Everything else,
   * including the document, stays live. Trigger and step conditions still
   * see the full context, because nothing they read is stored.
   */
  private stepInputContext(context: ExecutionContext): ExecutionContext {
    if (this.config.stripUserData !== true) {
      return context
    }
    // Plain shallow copies without `user`, so the step-data cleaner (which
    // only walks plain objects) still cleans whatever an expression returns,
    // e.g. `{{trigger}}` or `{{trigger.req}}`.
    const withoutUser = (value: unknown): unknown => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return value
      }
      const { user: _user, ...rest } = value as Record<string, unknown>
      return rest
    }
    const trigger = withoutUser(context.trigger) as ExecutionContext['trigger']
    for (const key of ['req', 'response', 'result']) {
      if (trigger[key] !== undefined) {
        trigger[key] = withoutUser(trigger[key])
      }
    }
    return { ...context, trigger }
  }

  /**
   * Clean a step's resolved input or its output before it is passed to the
   * step's job, stored on the run, or exposed to later steps as
   * `steps.<slug>`. Unlike `safeSerialize`, this keeps every other key and
   * value as it is, because the step receives the result at runtime:
   * - AUTH_SECRET_KEYS are dropped at any depth (an input like
   *   `{{trigger.previousDoc}}` on an auth collection would otherwise carry
   *   the password hash into the step, the run and `payload-jobs`).
   * - With `stripUserData`, a `user` key whose value is an object (a user
   *   document) is dropped outside DOCUMENT_KEYS. Scalar `user` values, such
   *   as a relationship id, are kept.
   * Session token keys are not touched here: `token` is a common, legitimate
   * input name, and a session token only reaches a step input when the
   * workflow references it explicitly.
   *
   * `authored` is given for a step's input and says what to do with a key
   * from AUTH_SECRET_KEYS that the step's configuration itself has, that
   * is, one the workflow's author wrote (`authentication.password` of an
   * HTTP step, `data.password` of a create-document step). `config` is the
   * configuration before its expressions were evaluated.
   * - `secrets: 'keep'` keeps the value: this is the copy for the step's
   *   handler, which cannot do what it was configured to do without it.
   * - `secrets: 'redact'` puts a placeholder in its place: this is the copy
   *   to store, where the placeholder shows that a value is configured
   *   without showing it.
   * Either way this follows the configuration's literal objects and arrays
   * only. Whatever an expression returned has a string (the expression) in
   * the configuration, so everything inside it is cleaned as described
   * above, also when it sits under a key the author wrote. Without
   * `authored` every such key is dropped.
   */
  private sanitizeStepData<T>(value: T, authored?: { config: unknown; secrets: 'keep' | 'redact' }): T {
    const stripUser = this.config.stripUserData === true
    // Maps each visited original to its cleaned copy. The copy is registered
    // before its children are cleaned, so an object referenced twice (e.g.
    // `{{trigger}}` next to `{{trigger.previousDoc}}`) is cleaned every time
    // it appears, and a cycle maps back to the cleaned copy instead of
    // recursing forever. Inside and outside a document the rules differ, so
    // each has its own map.
    const cleanedOutside = new WeakMap<object, unknown>()
    const cleanedInside = new WeakMap<object, unknown>()

    // `template` is the part of `authored` at the position of `value`, or
    // undefined once the walk has left what the configuration spells out.
    const clean = (value: unknown, inDocument: boolean, template?: unknown): unknown => {
      if (value === null || typeof value !== 'object') {
        return value
      }
      // A document of the trigger (or a part of one) that has redacted
      // fields is replaced by its redacted copy before anything else.
      const current: object = (this.redactedCopies.get(value) as object | undefined) ?? value
      const cleaned = inDocument ? cleanedInside : cleanedOutside
      const done = cleaned.get(current)
      if (done !== undefined) {
        return done
      }
      if (Array.isArray(current)) {
        const copy: unknown[] = []
        cleaned.set(current, copy)
        const templateItems = Array.isArray(template) ? template : undefined
        current.forEach((item, index) => {
          copy.push(clean(item, inDocument, templateItems?.[index]))
        })
        return copy
      }
      const proto = Object.getPrototypeOf(current)
      if (proto !== Object.prototype && proto !== null) {
        // Dates, Buffers and class instances are passed through untouched.
        return current
      }

      const copy: Record<string, unknown> = {}
      cleaned.set(current, copy)
      const templateKeys = isLiteralObject(template) ? template : undefined
      for (const [key, val] of Object.entries(current as Record<string, unknown>)) {
        const authoredKey = templateKeys !== undefined && Object.hasOwn(templateKeys, key)
        if (AUTH_SECRET_KEYS.has(key) && !authoredKey) {
          continue
        }
        if (stripUser && !inDocument && key === 'user' && val !== null && typeof val === 'object') {
          continue
        }
        if (AUTH_SECRET_KEYS.has(key) && authored?.secrets === 'redact') {
          // Nothing to hide in an empty setting, and showing it as empty
          // tells the reader that no value is configured.
          copy[key] = val === undefined || val === null || val === '' ? val : REDACTED
          continue
        }
        copy[key] = clean(val, inDocument || DOCUMENT_KEYS.has(key), authoredKey ? templateKeys[key] : undefined)
      }
      return copy
    }

    return clean(value, false, authored?.config) as T
  }

  /**
   * Decide who the run of `context` acts as (the workflow's "Run as"
   * setting), and reduce the trigger in `context` to what that user may
   * read. Under `system` the context is left as it is.
   *
   * `execute` does this itself. A caller that evaluates a trigger condition
   * first calls it before that, so the condition cannot read (and act on) a
   * field the run's user may not see. The result is remembered per context,
   * so calling it again does nothing.
   *
   * Never throws: when the user cannot be used (see `ResolvedRunAs.error`)
   * the trigger is reduced to what the public may read, and `execute`
   * records the run as failed.
   */
  async prepareRunAs(
    workflow: PayloadWorkflow,
    context: ExecutionContext,
    req: PayloadRequest,
    storedRun?: { runAs?: unknown; runAsUser?: unknown }
  ): Promise<ResolvedRunAs> {
    const prepared = this.runAsByContext.get(context)
    if (prepared) {
      return prepared
    }
    let runAs: ResolvedRunAs
    try {
      runAs = await resolveRunAs(this.payload, workflow, req, storedRun)
      if (runAs.mode !== 'system') {
        context.trigger = await applyUserAccessToTrigger(this.payload, req, runAs.user, context.trigger)
      }
    } catch (error) {
      // Working out what the user may read failed in a way that leaves no
      // safe version of the trigger's documents, so none of them reaches
      // the run that records the failure.
      const { collection, global, operation, type } = context.trigger ?? {}
      context.trigger = { collection, global, operation, type }
      runAs = {
        error: `Could not work out what the workflow's run-as user may read: ${describeError(error)}`,
        mode: normalizeRunAsMode(workflow.runAs),
        user: null
      }
    }
    this.runAsByContext.set(context, runAs)
    return runAs
  }

  /**
   * The compiled field policy this executor applies, or undefined without
   * one. Everything in the executor that applies the policy gets its plans
   * here, so a policy chosen per run would only have to be returned from
   * this method.
   */
  private policyPlans(scope: PolicyScope): PolicyPlans | undefined {
    return getPolicyPlans(this.payload, scope)
  }

  /**
   * The trigger context as it may be stored: with the whole field policy
   * applied to its documents. The live context that conditions and step
   * input expressions read keeps the fields of a denylist (unless
   * `hideFromExpressions`), so a step can still be given such a field by
   * naming it.
   */
  private storedTrigger(trigger: ExecutionContext['trigger']): ExecutionContext['trigger'] {
    const plans = this.policyPlans('stored')
    if (!plans || trigger === null || typeof trigger !== 'object') {
      return trigger
    }
    let redacted = this.redactedTriggers.get(trigger)
    if (!redacted) {
      redacted = applyTriggerPolicy(plans, trigger, this.redactedCopies)
      this.redactedTriggers.set(trigger, redacted)
    }
    return redacted
  }

  /**
   * Replace the trigger of a context that was read from a stored run by its
   * version under the current field policy. Stored trigger data normally had
   * the policy applied when it was written; applying it again covers runs
   * stored before the policy was configured or under an older one.
   */
  private useStoredTrigger(context: ExecutionContext): void {
    context.trigger = applyTriggerPolicy(this.policyPlans('stored'), context.trigger)
    this.storedTriggerContexts.add(context)
  }

  /**
   * Warn when an expression reads a field that the field policy removes
   * from what the expression sees (see policy-warnings.ts). Such a read
   * yields nothing instead of failing, so without a warning the mistake
   * only shows as a step that received an empty value.
   *
   * `place` says where in the workflow the expressions are. Each place of a
   * workflow version is checked once per process, and each path is reported
   * once per workflow: to the server log and, when the check happens inside
   * a run, to that run's logs.
   */
  public warnAboutRemovedFields(
    workflow: { id: number | string; name?: string; updatedAt?: unknown },
    place: string,
    expressions: (() => string[]) | string[],
    context: ExecutionContext,
    run?: Pick<RunState, 'logs'>
  ): void {
    const outputPlans = this.policyPlans('stored')
    if (!outputPlans) {
      return
    }
    const stored = this.storedTriggerContexts.has(context)
    const trigger = context.trigger ?? {}
    const triggerEntity: { kind: EntityKind; slug: string } | undefined = typeof trigger.collection === 'string'
      ? { kind: 'collection', slug: trigger.collection }
      : typeof trigger.global === 'string'
        ? { kind: 'global', slug: trigger.global }
        : undefined
    // What an expression can read depends on the trigger's collection and on
    // whether the trigger is live, so those are part of what was checked.
    const checkKey = [
      workflow.id,
      String(workflow.updatedAt ?? ''),
      place,
      triggerEntity ? `${triggerEntity.kind}:${triggerEntity.slug}` : '',
      stored ? 'stored' : 'live'
    ].join('|')
    if (!shouldCheck(this.payload, checkKey)) {
      return
    }
    const warnings = findRemovedPaths(typeof expressions === 'function' ? expressions() : expressions, {
      outputPlans,
      stepCollection: (slug) => {
        const collection = (context.steps[slug] as { input?: { collectionSlug?: unknown } } | undefined)?.input?.collectionSlug
        return typeof collection === 'string' ? collection : undefined
      },
      triggerEntity,
      triggerPlans: stored ? outputPlans : this.policyPlans('live')
    })
    for (const warning of warnings) {
      if (!shouldWarn(this.payload, workflow.id, warning.path)) {
        continue
      }
      const message = `Workflow "${workflow.name ?? String(workflow.id)}", ${place}, ${warning.message}`
      this.logger.warn({ path: warning.path, workflowId: workflow.id }, message)
      run?.logs.push({ level: 'warn', message, timestamp: new Date().toISOString() })
    }
  }

  /** Serializes the trigger context for `triggerData` and `inputs` of a run. */
  private serializeTrigger(trigger: ExecutionContext['trigger']): unknown {
    return this.safeSerialize(this.storedTrigger(trigger))
  }

  /** Serializes the whole execution context for the `context` field of a run. */
  private serializeContext(context: ExecutionContext): unknown {
    return this.safeSerialize({ ...context, trigger: this.storedTrigger(context.trigger) })
  }

  /**
   * Safely serialize an object for storage
   */
  private safeSerialize(obj: unknown): unknown {
    // The objects on the path from the root to the value being serialized.
    // Only an object that contains itself is a cycle. An object that merely
    // appears twice is serialized twice: a step's context entry is stored
    // under its slug and under its display name, and both keys have to hold
    // the entry rather than one of them a placeholder.
    const ancestors = new WeakSet()

    // Keys to completely exclude from serialization
    const excludeKeys = new Set([
      'table',
      'schema',
      '_',
      '__',
      'payload', // Exclude payload instance (contains entire config)
      'res', // Exclude response object
      'transactionID',
      'i18n',
      'fallbackLocale',
    ])

    // For req object, only keep these useful debugging properties
    const reqAllowedKeys = new Set([
      'payloadAPI', // 'local', 'REST', or 'GraphQL'
      'locale',
      'user', // authenticated user
      'method', // HTTP method
      'url', // request URL
    ])

    // AUTH_SECRET_KEYS are dropped everywhere, SESSION_TOKEN_KEYS outside the
    // document. With `stripUserData`, every `user` key outside the document
    // is dropped too: `req.user`, a trigger's own `user` (custom triggers,
    // auth hooks), afterMe's `response.user`, afterOperation's `result.user`.
    const stripUser = this.config.stripUserData === true

    const serialize = (value: unknown, parentKey?: string, inDocument = false): unknown => {
      if (value === null || typeof value !== 'object') {
        return value
      }
      if (ancestors.has(value)) {
        return '[Circular Reference]'
      }
      ancestors.add(value)
      try {
        return serializeChildren(value, parentKey, inDocument)
      } finally {
        ancestors.delete(value)
      }
    }

    const serializeChildren = (value: object, parentKey: string | undefined, inDocument: boolean): unknown => {
      if (Array.isArray(value)) {
        return value.map((v) => serialize(v, undefined, inDocument))
      }

      const result: Record<string, unknown> = {}
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        try {
          if (excludeKeys.has(key) || AUTH_SECRET_KEYS.has(key)) {
            continue
          }
          if (!inDocument && SESSION_TOKEN_KEYS.has(key)) {
            continue
          }
          if (stripUser && !inDocument && key === 'user') {
            continue
          }
          // Special handling for req object - only include allowed keys
          if (parentKey === 'req' && !reqAllowedKeys.has(key)) {
            continue
          }
          result[key] = serialize(val, key, inDocument || DOCUMENT_KEYS.has(key))
        } catch {
          result[key] = '[Non-serializable]'
        }
      }
      return result
    }

    return serialize(obj)
  }

  /**
   * Build a `skipped` result for `step` when a step it depends on failed (or
   * was itself skipped for that reason), so the step does not run with that
   * dependency's output missing. Returns undefined when the step should run.
   *
   * A step with its own `condition` is not skipped here: its condition decides,
   * which lets a step such as one with `steps.<slug>.state = 'failed'` handle
   * the failure of the step it depends on.
   */
  private skipForFailedDependency(
    step: ResolvedStep,
    context: ExecutionContext,
    unavailableSlugs: Map<string, 'failed' | 'skipped'>
  ): StepResult | undefined {
    if (step.condition) {
      return undefined
    }
    const failedDependency = step.dependencies.find((dep) => unavailableSlugs.has(dep))
    if (!failedDependency) {
      return undefined
    }

    const reason = unavailableSlugs.get(failedDependency) === 'failed'
      ? `Dependency "${failedDependency}" failed`
      : `Dependency "${failedDependency}" was skipped because a step it depends on failed`
    this.logger.info({ stepName: step.stepName, dependency: failedDependency }, 'Skipping step: a dependency failed')

    const now = new Date().toISOString()
    const output = { reason, skipped: true }
    this.setStepContext(context, step, { state: 'skipped', output })
    return {
      step: step.stepId,
      slug: step.slug,
      stepName: step.stepName,
      stepIndex: step.stepIndex,
      status: 'skipped',
      startedAt: now,
      completedAt: now,
      output
    }
  }

  /**
   * Find the earlier succeeded result that can stand in for `step`, if any.
   *
   * A step is only reused when every step it depends on was reused too:
   * if a dependency runs again, its output may differ, so the dependent's
   * earlier output is stale. Batches run in dependency order, so
   * `reusedSlugs` already holds the outcome for every dependency, which makes
   * the check transitive.
   */
  private findReusableResult(
    step: ResolvedStep,
    previous: PreviousStepResult[] | undefined,
    reusedSlugs: Set<string>
  ): PreviousStepResult | undefined {
    if (!step.dependencies.every((dep) => reusedSlugs.has(dep))) {
      return undefined
    }
    return previous?.find((candidate) =>
      candidate.status === 'succeeded' &&
      candidate.stepIndex === step.stepIndex &&
      String(relationId(candidate.step)) === String(step.stepId) &&
      // Expressions and dependencies refer to a step by slug, so a result
      // stored under another slug belongs to a different step. Results
      // stored before the slug was recorded only match on position and step.
      (!candidate.slug || candidate.slug === step.slug)
    )
  }

  /**
   * Execute a workflow with the given context.
   *
   * With the default `execution.mode: 'inline'` every step runs before this
   * method returns, so a caller inside a collection hook waits for all of
   * them. With `execution.mode: 'queue'` this only records a `pending` run and
   * queues a `WORKFLOW_RUN_TASK_SLUG` job; the steps run when the host's job
   * runner picks that job up (see `executeQueuedRun`).
   *
   * @returns The id of the `workflow-runs` record. If a step fails with
   *   `errorHandling: 'stop'`, the failure is recorded on the run and the error
   *   is rethrown; use `options.onRunCreated` to get the id in that case.
   *   In queue mode the id of the `pending` run is returned as soon as its
   *   job is queued; `options.inline` runs the steps right away instead.
   */
  async execute(
    workflow: PayloadWorkflow,
    context: ExecutionContext,
    req: PayloadRequest,
    firedTrigger?: any,
    options: ExecuteOptions = {}
  ): Promise<number | string> {
    req = await this.requestForRun(req)

    this.logger.info({
      workflowId: workflow.id,
      workflowName: workflow.name,
      triggerId: firedTrigger?.id,
      triggerName: firedTrigger?.name
    }, 'Starting workflow execution')

    const resolvedSteps = await this.resolveWorkflowSteps(workflow)
    const queued = this.config.execution?.mode === 'queue' && options.inline !== true
    if (options.triggerFromStoredRun) {
      this.useStoredTrigger(context)
    }
    const runAs = await this.prepareRunAs(workflow, context, req, options.runAsFromRun)

    const startedAt = Date.now()
    const workflowRun = await this.payload.create({
      collection: 'workflow-runs',
      data: {
        workflow: workflow.id,
        workflowVersion: 1,
        firedTrigger: firedTrigger?.id,
        triggerData: this.serializeTrigger(context.trigger),
        status: queued ? 'pending' : 'running',
        runAs: runAs.mode,
        runAsUser: toStoredRunUser(runAs.ref),
        startedAt: new Date(startedAt).toISOString(),
        triggeredBy: this.describeTriggeredBy(req?.user ?? context.trigger.req?.user),
        stepResults: this.pendingStepResults(resolvedSteps),
        context: this.serializeContext(context),
        inputs: this.serializeTrigger(context.trigger),
        logs: [{
          timestamp: new Date().toISOString(),
          level: 'info',
          message: options.startMessage ?? (queued ? 'Workflow execution queued' : 'Workflow execution started')
        }]
      },
      req
    })

    options.onRunCreated?.(workflowRun.id)

    this.logger.info({
      workflowRunId: workflowRun.id,
      workflowId: workflow.id
    }, 'Workflow run record created')

    if (runAs.error) {
      // No step may run without the user the workflow is meant to act as.
      // The run is stored, so the failure shows up in the run history.
      await this.recordRunFailure(
        workflowRun.id,
        runAs.error,
        {
          logs: [
            ...(workflowRun.logs || []),
            { timestamp: new Date().toISOString(), level: 'error', message: `Workflow execution failed: ${runAs.error}` }
          ]
        },
        req
      )
      this.logger.error({ workflowId: workflow.id, workflowRunId: workflowRun.id }, runAs.error)
      throw new Error(runAs.error)
    }

    if (queued) {
      const queue = this.config.execution?.queue
      await this.payload.jobs.queue({
        // The depth is stored with the job because the request that knows it
        // is gone by the time a job runner executes the run.
        input: { depth: normalizeDepth(options.depth), workflowRunId: String(workflowRun.id) },
        ...(queue ? { queue } : {}),
        req,
        task: WORKFLOW_RUN_TASK_SLUG,
      })
      this.logger.info({
        workflowRunId: workflowRun.id,
        workflowId: workflow.id,
        queue: queue ?? 'default'
      }, 'Workflow run queued')
      return workflowRun.id
    }

    await this.runSteps(
      workflow,
      context,
      req,
      workflowRun,
      resolvedSteps,
      firedTrigger?.id,
      {
        depth: normalizeDepth(options.depth),
        keepRun: options.keepRun,
        onRunDiscarded: options.onRunDiscarded,
        reuseSucceededSteps: this.reusableUnder(runAs, options),
        runAs,
        startedAt
      }
    )
    return workflowRun.id
  }

  /**
   * The request a run does its own reads and writes with.
   *
   * A caller's request that is part of an open transaction is used as it is:
   * the caller decided that the run's records belong to that transaction
   * (a queued run and its job, written by a hook, are stored or rolled back
   * with the triggering change).
   *
   * Any other request is only shared as far as the user, locale and context
   * go. The run gets a view of it with a `transactionID` of its own, because
   * Payload opens a transaction for each write on the request it is given
   * and leaves its id there until the commit. On the caller's request that
   * transaction would be picked up by whatever else uses the request at the
   * same moment: a second workflow started from the same request, or the
   * caller's own operations. Those would then write in a transaction that
   * the run commits under them, which MongoDB answers with an error.
   */
  private async requestForRun(req: PayloadRequest): Promise<PayloadRequest> {
    if (!req || await hasActiveTransaction(this.payload, req)) {
      return req
    }
    return withoutTransaction(req)
  }

  /**
   * The earlier step results a repeated run may reuse. Outputs are what the
   * earlier run's user could read, so they are only reused when this run
   * acts as the same user in the same mode; otherwise every step runs again.
   */
  private reusableUnder(runAs: ResolvedRunAs, options: ExecuteOptions): PreviousStepResult[] | undefined {
    const earlier = options.runAsFromRun
    if (!options.reuseSucceededSteps || !earlier) {
      return options.reuseSucceededSteps
    }
    const earlierRef = toRunAsUserRef(earlier.runAsUser)
    const sameUser = earlierRef?.relationTo === runAs.ref?.relationTo &&
      String(earlierRef?.value ?? '') === String(runAs.ref?.value ?? '')
    if (normalizeRunAsMode(earlier.runAs) === runAs.mode && (runAs.mode === 'system' || sameUser)) {
      return options.reuseSucceededSteps
    }
    this.logger.info('Not reusing step results of the earlier run: it ran as another user or in another mode')
    return undefined
  }

  /**
   * Run the steps of a run that `execute` queued with `execution.mode: 'queue'`.
   * Called by the `WORKFLOW_RUN_TASK_SLUG` job handler.
   *
   * The trigger context is rebuilt from the run's stored `triggerData`, so
   * expressions see the serialized trigger (doc, previousDoc, operation, ...)
   * rather than the live hook arguments, and steps run with the job runner's
   * `req` rather than the request that fired the trigger.
   *
   * Who the run acts as is decided again here, from the workflow as it is
   * now and with the user loaded now: the run only stored who triggered it,
   * never what that user was allowed to do.
   */
  async executeQueuedRun(workflowRunId: number | string, req: PayloadRequest, depth = 0): Promise<void> {
    req = await this.requestForRun(req)

    const workflowRun = await this.payload.findByID({
      collection: 'workflow-runs',
      id: workflowRunId,
      depth: 0,
      req
    })

    if (workflowRun.status !== 'pending') {
      // A job retried after the run already started must not run the steps twice.
      this.logger.warn({
        workflowRunId,
        status: workflowRun.status
      }, 'Skipping queued workflow run that is no longer pending')
      return
    }

    const workflowId = typeof workflowRun.workflow === 'object' && workflowRun.workflow !== null
      ? (workflowRun.workflow as { id: number | string }).id
      : workflowRun.workflow as number | string
    const firedTriggerId = typeof workflowRun.firedTrigger === 'object' && workflowRun.firedTrigger !== null
      ? (workflowRun.firedTrigger as { id: number | string }).id
      : (workflowRun.firedTrigger as number | string | null | undefined) ?? undefined

    // A run that `suspendForRetry` paused is `pending` again but already has
    // step results; a run that never started has only untouched placeholders.
    const storedResults = (workflowRun.stepResults ?? []) as PreviousStepResult[]
    const resuming = storedResults.some((result) =>
      (result.status !== 'pending' && result.status !== null && result.status !== undefined) ||
      (result.attempts ?? 0) > 0
    )
    // The workflow's timeout counts from the first start, also across pauses.
    const startedAt = resuming && workflowRun.startedAt
      ? new Date(workflowRun.startedAt as string).getTime()
      : Date.now()

    const context: ExecutionContext = {
      steps: {},
      trigger: (workflowRun.triggerData as ExecutionContext['trigger'] | null) ?? {}
    }
    this.useStoredTrigger(context)

    let workflow: PayloadWorkflow
    let resolvedSteps: ResolvedStep[]
    let startedRun: { id: number | string; logs?: unknown[] | null }
    let runAs: ResolvedRunAs
    let claimed = false
    try {
      workflow = await this.payload.findByID({
        collection: 'workflows',
        id: workflowId,
        depth: 2,
        req
      }) as unknown as PayloadWorkflow
      if (isDraftWorkflow(workflow)) {
        // Unpublished after the run was queued (or suspended for a retry).
        // What is stored now is a draft nobody released, so no step runs
        // and the run is recorded as failed with the reason.
        throw new Error(draftWorkflowMessage(workflowId))
      }
      resolvedSteps = await this.resolveWorkflowSteps(workflow)
      claimed = await this.claimPendingRun(workflowRun.id, req)
      if (!claimed) {
        this.logger.warn({ workflowRunId }, 'Queued workflow run was already claimed by another job runner')
        return
      }
      runAs = await this.prepareRunAs(workflow, context, req, workflowRun as { runAs?: unknown; runAsUser?: unknown })
      if (runAs.error) {
        throw new Error(runAs.error)
      }
      // The run is ours now; record the start through the normal API so
      // hooks run. A failure here throws and marks the run failed below.
      const started = await this.writeUnlessCancelled(
        workflowRun.id,
        ['running'],
        {
          ...(resuming ? {} : { startedAt: new Date(startedAt).toISOString() }),
          // The workflow's setting may have changed since the run was queued.
          runAs: runAs.mode,
          runAsUser: toStoredRunUser(runAs.ref),
          logs: [
            ...(workflowRun.logs || []),
            {
              timestamp: new Date().toISOString(),
              level: 'info',
              message: resuming ? 'Workflow execution resumed' : 'Workflow execution started'
            }
          ]
        },
        req
      )
      if (!started) {
        // Cancelled between the claim and this write. No step has started.
        this.logger.info({ workflowRunId }, 'Queued workflow run was cancelled before its first step')
        return
      }
      startedRun = started as typeof startedRun
    } catch (error) {
      // Without this the run would stay 'pending' forever. Only mark it failed
      // when this runner holds the claim, or can still take it: a run another
      // runner claimed in the meantime belongs to that runner.
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      const ownsRun = claimed || await this.claimPendingRun(workflowRun.id, req).catch(() => false)
      if (!ownsRun) {
        throw error
      }
      await this.recordRunFailure(
        workflowRun.id,
        `Could not start queued workflow run: ${errorMessage}`,
        {},
        req
      )
      throw error
    }

    await this.runSteps(workflow, context, req, startedRun, resolvedSteps, firedTriggerId, {
      canDefer: true,
      depth: normalizeDepth(depth),
      resumeFrom: resuming ? storedResults : undefined,
      runAs,
      startedAt
    })
  }

  /**
   * Atomically switch a run from `pending` to `running`. Returns `false` when
   * the run was not pending any more, i.e. another job runner claimed it.
   *
   * Payload's `update({ where })` reads the matching ids and then updates each
   * one, so two runners could both see `pending`. `claimUpdate` instead sends
   * one conditional statement on Postgres, SQLite and MongoDB, inside the
   * request's transaction when it has one, so the claim does not wait on a
   * lock that same transaction holds.
   *
   * For any other adapter `claimUpdate` has no atomic statement and says so;
   * the claim then falls back to a conditional `payload.update`, which is
   * best-effort under concurrency. Errors are thrown, never read as "claimed".
   */
  private async claimPendingRun(runId: number | string, req: PayloadRequest): Promise<boolean> {
    try {
      return await claimUpdate(this.payload, {
        id: runId,
        collection: 'workflow-runs',
        onlyIf: { status: 'pending' },
        req,
        set: { status: 'running' },
      })
    } catch (error) {
      if (!(error instanceof AtomicUpdateUnavailableError)) {
        throw error
      }
    }

    const claimed = await this.payload.update({
      collection: 'workflow-runs',
      data: { status: 'running' },
      req,
      where: {
        and: [
          { id: { equals: runId } },
          { status: { equals: 'pending' } }
        ]
      }
    })
    if (claimed.errors.length > 0) {
      throw new Error(`Could not claim workflow run ${String(runId)}: ${claimed.errors.map((e) => e.message).join('; ')}`)
    }
    return claimed.docs.length > 0
  }

  private pendingStepResults(resolvedSteps: ResolvedStep[]): StepResult[] {
    return resolvedSteps.map((step) => ({
      step: step.stepId,
      slug: step.slug,
      stepName: step.stepName,
      stepIndex: step.stepIndex,
      status: 'pending'
    }))
  }

  /**
   * Value stored in `workflow-runs.triggeredBy`. With `stripUserData` the
   * user's email is replaced by a `<collection>:<id>` reference so the run
   * record holds no personal data about who triggered it.
   */
  private describeTriggeredBy(user?: { collection?: string; email?: string; id?: number | string } | null): string {
    if (!user) {
      return 'system'
    }
    if (this.config.stripUserData) {
      return user.id !== undefined ? `${user.collection ?? 'user'}:${user.id}` : 'user'
    }
    return user.email || 'system'
  }

  /**
   * Run the resolved steps batch by batch and record progress on the run.
   *
   * `options.startedAt` is when the run started (epoch ms); the workflow's
   * `timeout` counts from there, so for a run resumed after a deferred retry
   * the waiting time counts too. `options.resumeFrom` holds the step results
   * stored when the run was suspended. `options.canDefer` allows suspending
   * the run for a long retry delay; it requires the caller to be the
   * queued-run job, because resuming needs a job runner.
   */
  private async runSteps(
    workflow: PayloadWorkflow,
    context: ExecutionContext,
    req: PayloadRequest,
    workflowRun: { id: number | string; logs?: unknown[] | null },
    resolvedSteps: ResolvedStep[],
    firedTriggerId: number | string | undefined,
    options: {
      canDefer?: boolean
      depth: number
      keepRun?: boolean
      onRunDiscarded?: (workflowRunId: number | string) => void
      resumeFrom?: PreviousStepResult[]
      reuseSucceededSteps?: PreviousStepResult[]
      runAs: ResolvedRunAs
      startedAt: number
    }
  ): Promise<void> {
    const { resumeFrom, reuseSucceededSteps } = options
    const stepResults = this.pendingStepResults(resolvedSteps)
    // Claim every step's slug before any batch runs, so a display-name alias
    // can never take another step's slug key (see setStepContext). Done here
    // so inline, queued and retried runs all get it.
    this.seedStepContextOwners(context, resolvedSteps)

    // Create job metadata for tracking workflow context in payload-jobs
    const jobMeta: WorkflowJobMeta = {
      automationWorkflowId: workflow.id,
      automationWorkflowRunId: workflowRun.id,
      automationTriggerId: firedTriggerId,
    }

    const run: RunState = {
      abort: new AbortController(),
      canDefer: options.canDefer === true,
      cancelled: cancelledInThisProcess(this.payload, workflowRun.id) !== undefined,
      chain: { depth: options.depth, workflowId: workflow.id, workflowName: workflow.name },
      closed: false,
      inFlight: new Map(),
      logs: [],
      maxInProcessRetryDelay: nonNegativeInteger(
        this.config.execution?.maxInProcessRetryDelay,
        DEFAULT_MAX_IN_PROCESS_RETRY_DELAY_MS
      ),
      runAs: options.runAs
    }
    if (run.runAs.mode !== 'system') {
      run.logs.push({
        level: 'info',
        message: `Steps run as ${describeRunAs(run.runAs)}`,
        timestamp: new Date().toISOString()
      })
    }
    const unregister = registerCancellableRun(this.payload, workflowRun.id, {
      cancel: () => {
        run.cancelled = true
        // Ends a wait for a retry, which then does not happen.
        run.abort.abort()
      }
    })

    // The workflow's `timeout` limits the whole run. When it passes, the run
    // is closed first (so steps still in flight stop recording) and then the
    // batch being awaited is abandoned through `timedOut`. A timeout above
    // MAX_TIMER_MS (about 24.8 days) is enforced at that maximum.
    const timeoutMs = typeof workflow.timeout === 'number' && workflow.timeout > 0 ? workflow.timeout : undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let timedOut: Promise<never> | undefined
    if (timeoutMs !== undefined) {
      const remaining = options.startedAt + timeoutMs - Date.now()
      timedOut = new Promise<never>((_, reject) => {
        timeoutTimer = setTimeout(() => {
          run.closed = true
          run.abort.abort()
          reject(new WorkflowTimeoutError(timeoutMs))
        }, Math.min(Math.max(0, remaining), MAX_TIMER_MS))
      })
      // Awaited through Promise.race below; this handler only keeps a timeout
      // that fires between two batches from being an unhandled rejection.
      timedOut.catch(() => undefined)
    }

    try {
      if (timeoutMs !== undefined && Date.now() >= options.startedAt + timeoutMs) {
        // A resumed run whose retry wait outlasted the timeout.
        throw new WorkflowTimeoutError(timeoutMs)
      }

      const executionBatches = this.resolveExecutionOrder(resolvedSteps)
      // Slugs of steps whose earlier result was reused (see findReusableResult).
      const reusedSlugs = new Set<string>()
      // Slugs of steps that failed, or were skipped because a step they depend
      // on failed. Only populated with errorHandling 'continue', since
      // 'stop' and 'retry' end the run at the first failed step.
      const unavailableSlugs = new Map<string, 'failed' | 'skipped'>()

      this.logger.info({
        batchCount: executionBatches.length,
        batchSizes: executionBatches.map(b => b.length)
      }, 'Resolved step execution order')

      for (let batchIndex = 0; batchIndex < executionBatches.length; batchIndex++) {
        const batch = executionBatches[batchIndex]

        if (run.closed && timeoutMs !== undefined) {
          // The timeout fired while the previous batch was being saved.
          throw new WorkflowTimeoutError(timeoutMs)
        }
        if (run.cancelled) {
          await this.finishCancelledRun(workflowRun, stepResults, context, run, req)
          return
        }

        this.logger.info({
          batchIndex,
          stepCount: batch.length,
          stepNames: batch.map(s => s.stepName)
        }, 'Executing batch')

        const batchPromises = batch.map(async (step) => {
          const idx = stepResults.findIndex(r => r.stepIndex === step.stepIndex)
          const record = (result: StepResult): StepResult => {
            if (idx !== -1) {
              stepResults[idx] = result
            }
            return result
          }

          // A step that finished before the run was suspended keeps its result.
          const stored = this.findStoredResult(step, resumeFrom)
          const restored = stored && this.restoreStepResult(step, stored, context)
          if (restored) {
            if (restored.status === 'failed' || (restored.status === 'skipped' && !step.condition)) {
              // Without a condition, a step can only have been skipped because
              // a step it depends on failed.
              unavailableSlugs.set(step.slug, restored.status)
            }
            return record(restored)
          }

          const skipped = this.skipForFailedDependency(step, context, unavailableSlugs)
          if (skipped) {
            unavailableSlugs.set(step.slug, 'skipped')
            return record(skipped)
          }

          const reusable = this.findReusableResult(step, reuseSucceededSteps, reusedSlugs)
          if (reusable) {
            const now = new Date().toISOString()
            const reused: StepResult = {
              step: step.stepId,
              slug: step.slug,
              stepName: step.stepName,
              stepIndex: step.stepIndex,
              status: 'succeeded',
              startedAt: now,
              completedAt: now,
              duration: 0,
              // Results stored before secret stripping or credential
              // redaction existed, or under an older field policy, may still
              // carry what is removed today, so clean them again before reuse.
              input: redactCredentials(this.sanitizeStepData(reusable.input ?? undefined)),
              output: applyStepOutputPolicy(
                this.policyPlans('stored'),
                reusable.input,
                this.sanitizeStepData(reusable.output ?? {})
              )
            }
            this.setStepContext(context, step, {
              state: 'succeeded',
              input: reused.input,
              output: reused.output
            })
            reusedSlugs.add(step.slug)
            this.logger.info({ stepName: step.stepName }, 'Reusing succeeded step result from the earlier run')
            return record(reused)
          }

          // A stored result that is still pending but has attempts is a step
          // waiting for a deferred retry: continue its attempt count.
          const resume: StepResume | undefined = stored && (stored.attempts ?? 0) > 0
            ? {
                attempts: stored.attempts ?? 0,
                lastError: stored.lastError ?? undefined,
                notBefore: stored.nextRetryAt ? new Date(stored.nextRetryAt).getTime() : undefined,
                startedAt: stored.startedAt ?? undefined
              }
            : undefined

          let result: StepResult
          try {
            // Each step gets a request of its own as far as transactions go.
            // Payload opens a transaction per write on the request it is
            // given, and an operation that finds one open on that request
            // joins it. Steps sharing the run's request would therefore write
            // in each other's transactions: on MongoDB the server rejects
            // commands that reach it concurrently on one transaction, and on
            // every database a step's bookkeeping would be committed or
            // rolled back together with that of another step.
            //
            // The request also names this run in its context, which is how a
            // workflow started by the step's writes is recognised as started
            // by this run (see loop-guard.ts).
            result = await this.executeStep(
              workflow,
              step,
              context,
              withWorkflowChain(withoutTransaction(req), run.chain),
              jobMeta,
              run,
              resume
            )
          } catch (error) {
            // executeStep reports failed attempts in its result; this is an
            // error outside an attempt (e.g. while resolving the input).
            result = {
              ...stepResults[idx],
              status: 'failed',
              error: error instanceof Error ? error.message : 'Unknown error',
              completedAt: new Date().toISOString()
            }
          }

          if (run.closed) {
            // The run was already recorded as timed out or failed; this
            // step's late outcome must not overwrite what was stored.
            return undefined
          }
          record(result)

          if (result.status === 'failed') {
            unavailableSlugs.set(step.slug, 'failed')
            // In a cancelled run the failure is only recorded on the step: the
            // run already has its outcome and must not be reported as failed.
            if (!run.cancelled && (workflow.errorHandling === 'stop' || workflow.errorHandling === 'retry')) {
              throw new Error(result.error)
            }
            this.logger.warn({
              stepName: step.stepName,
              error: result.error
            }, 'Step failed but continuing due to error handling setting')
          }
          return result
        })

        await (timedOut ? Promise.race([Promise.all(batchPromises), timedOut]) : Promise.all(batchPromises))

        const waiting = stepResults.filter((result) => result.status === 'pending' && result.nextRetryAt)
        if (waiting.length > 0 && !run.cancelled) {
          if (!(await this.suspendForRetry(workflowRun, stepResults, waiting, context, run, req))) {
            await this.finishCancelledRun(workflowRun, stepResults, context, run, req)
          }
          return
        }

        const saved = await this.writeUnlessCancelled(
          workflowRun.id,
          ['running'],
          {
            stepResults,
            context: this.serializeContext(context)
          },
          req
        )
        if (!saved) {
          await this.finishCancelledRun(workflowRun, stepResults, context, run, req)
          return
        }
      }

      // Nothing may change the results while the run is being completed.
      run.closed = true


      if (!options.keepRun && await this.shouldDiscardRun(workflow, context, stepResults)) {
        if (await this.isCancelled(workflowRun.id, req)) {
          // `discardRunWhen` must not delete a cancelled run: somebody who
          // cancelled a run expects to find it afterwards.
          await this.finishCancelledRun(workflowRun, stepResults, context, run, req)
          return
        }
        if (await this.discardRun(workflow, workflowRun.id, req)) {
          options.onRunDiscarded?.(workflowRun.id)
          return
        }
        // The run could not be deleted; store it as completed like any other.
      }

      const outputs: Record<string, unknown> = {}
      for (const result of stepResults) {
        if (result.status === 'succeeded' && result.output) {
          outputs[result.stepName] = result.output
        }
      }

      const completed = await this.writeUnlessCancelled(
        workflowRun.id,
        ['running'],
        {
          status: 'completed',
          completedAt: new Date().toISOString(),
          stepResults,
          context: this.serializeContext(context),
          outputs,
          logs: [
            ...(workflowRun.logs || []),
            ...run.logs,
            {
              timestamp: new Date().toISOString(),
              level: 'info',
              message: 'Workflow execution completed successfully'
            }
          ]
        },
        req
      )
      if (!completed) {
        await this.finishCancelledRun(workflowRun, stepResults, context, run, req)
        return
      }

      this.logger.info({
        workflowRunId: workflowRun.id,
        workflowId: workflow.id
      }, 'Workflow execution completed')


    } catch (error) {
      // Close the run before anything is awaited: steps of the failed batch
      // may still be running or waiting to retry, and must not retry again or
      // change `stepResults` and the context while they are being saved.
      run.closed = true
      run.abort.abort()

      const errorMessage = describeError(error)

      // A step that was waiting for a deferred retry will not get it.
      for (const result of stepResults) {
        if (result.nextRetryAt) {
          result.nextRetryAt = null
        }
      }

      if (error instanceof WorkflowTimeoutError) {
        // Fail the steps that were running when the time ran out. Their task
        // handlers cannot be interrupted; cancelling the job only makes
        // Payload discard its result and never run it again.
        const completedAt = new Date().toISOString()
        for (const { jobId, result, step } of run.inFlight.values()) {
          const stepError = `Step timed out: the workflow exceeded its timeout of ${error.timeoutMs} ms while this step was running`
          const idx = stepResults.findIndex(r => r.stepIndex === step.stepIndex)
          if (idx !== -1) {
            stepResults[idx] = {
              ...result,
              status: 'failed',
              error: stepError,
              lastError: stepError,
              nextRetryAt: null,
              completedAt,
              duration: new Date(completedAt).getTime() - new Date(result.startedAt ?? completedAt).getTime()
            }
          }
          this.setStepContext(context, step, { state: 'failed', input: result.input, error: stepError })
          if (jobId !== undefined) {
            await this.cancelJob(jobId, req)
          }
        }
      }

      await this.recordRunFailure(
        workflowRun.id,
        errorMessage,
        {
          stepResults,
          context: this.serializeContext(context),
          logs: [
            ...(workflowRun.logs || []),
            ...run.logs,
            {
              timestamp: new Date().toISOString(),
              level: 'error',
              message: `Workflow execution failed: ${errorMessage}`
            }
          ]
        },
        req
      )

      this.logger.error({
        workflowRunId: workflowRun.id,
        workflowId: workflow.id,
        error: errorMessage
      }, 'Workflow execution failed')

      throw error
    } finally {
      clearTimeout(timeoutTimer)
      unregister()
    }
  }

  /**
   * Write to a run that this executor is working on, unless the run was
   * cancelled, and tell which of the two happened: the updated document, or
   * `null` when nothing was (or remains) written because the run is no longer
   * in one of the `from` statuses.
   *
   * Every write the executor makes to a run it is executing goes through
   * here, because Payload's `update` cannot be trusted with a status somebody
   * else may change: it reads the document, merges `data` into it and writes
   * the whole document back, so a `cancelled` stored between that read and
   * that write would be replaced by the status that was read, even when
   * `data` has no `status` at all.
   *
   * Where the database has transactions, the read is preceded, in the same
   * transaction, by a conditional write that sets the status to the value it
   * already has (`claimUpdate`). That write fails when the run is cancelled
   * and otherwise locks the row until the commit, so `cancelWorkflowRun`
   * either comes first and is seen here, or waits and finds what was written
   * here: a run that is still running, which it cancels, or a finished run,
   * which it leaves alone.
   *
   * Without transactions (SQLite by default, a MongoDB server that is not a
   * replica set) there is no lock, and a cancel can still land between the
   * read and the write. A cancel issued in this process is known from memory,
   * so it is checked again after the write and stored again when the write
   * replaced it. A cancel issued by another process on such a database, in
   * that same moment, is lost; that combination is the one gap.
   */
  private async writeUnlessCancelled(
    runId: number | string,
    from: Array<'pending' | 'running'>,
    data: Record<string, unknown>,
    req: PayloadRequest
  ): Promise<null | (Record<string, unknown> & { id: number | string })> {
    if (cancelledInThisProcess(this.payload, runId)) {
      return null
    }

    let heldStatus: string = from[0]
    let doc: Record<string, unknown> & { id: number | string }
    const ownsTransaction = await initTransaction(req)
    try {
      let held = false
      try {
        for (const status of from) {
          held = await claimUpdate(this.payload, {
            id: runId,
            collection: 'workflow-runs',
            onlyIf: { status },
            req,
            set: { status }
          })
          if (held) {
            heldStatus = status
            break
          }
        }
      } catch (error) {
        if (!(error instanceof AtomicUpdateUnavailableError)) {
          throw error
        }
        // An adapter without conditional writes: write as before this guard
        // existed, with only the in-memory check below.
        held = true
      }
      if (!held) {
        if (ownsTransaction) {
          await commitTransaction(req)
        }
        return null
      }
      doc = await this.payload.update({
        id: runId,
        collection: 'workflow-runs',
        data,
        req
      }) as unknown as Record<string, unknown> & { id: number | string }
      if (ownsTransaction) {
        await commitTransaction(req)
      }
    } catch (error) {
      if (ownsTransaction) {
        await killTransaction(req)
      }
      throw error
    }

    const cancelledAt = cancelledInThisProcess(this.payload, runId)
    if (cancelledAt) {
      // The cancel landed while the write above was under way and may have
      // been replaced by it. Put it back; this changes nothing when the
      // cancel came after the write and is still stored.
      const written = typeof data.status === 'string' ? data.status : heldStatus
      try {
        await claimUpdate(this.payload, {
          id: runId,
          collection: 'workflow-runs',
          onlyIf: { status: written },
          req,
          set: { completedAt: cancelledAt, status: 'cancelled' }
        })
      } catch (error) {
        this.logger.error({
          error: describeError(error),
          workflowRunId: runId
        }, 'Could not restore the cancelled status of a workflow run after a concurrent write')
      }
      return null
    }
    return doc
  }

  /** Whether the run is stored as cancelled, or was cancelled from this process. */
  private async isCancelled(runId: number | string, req: PayloadRequest): Promise<boolean> {
    if (cancelledInThisProcess(this.payload, runId)) {
      return true
    }
    const found = await this.payload.find({
      collection: 'workflow-runs',
      depth: 0,
      limit: 1,
      pagination: false,
      req,
      where: { id: { equals: runId } }
    })
    return found.docs[0]?.status === 'cancelled'
  }

  /**
   * Store what a cancelled run did before it stopped, without touching its
   * status, and never throw.
   *
   * Steps that were executing when the cancel came have finished by now and
   * keep their result. Steps that never started are stored as `skipped`, so
   * the run does not show steps that look as if they are still to come; a
   * step that was waiting for a retry keeps the failure of its last attempt.
   *
   * The write leaves `status` out. Payload then writes back the status it
   * reads, which is `cancelled` and can no longer change.
   */
  private async finishCancelledRun(
    workflowRun: { id: number | string; logs?: unknown[] | null },
    stepResults: StepResult[],
    context: ExecutionContext,
    run: RunState,
    req: PayloadRequest
  ): Promise<void> {
    run.closed = true
    run.abort.abort()

    const now = new Date().toISOString()
    for (const [index, result] of stepResults.entries()) {
      if (result.status !== 'pending' && result.status !== 'running') {
        continue
      }
      stepResults[index] = (result.attempts ?? 0) > 0
        ? { ...result, completedAt: now, error: result.lastError ?? CANCELLED_REASON, nextRetryAt: null, status: 'failed' }
        : { ...result, completedAt: now, nextRetryAt: null, output: { reason: CANCELLED_REASON, skipped: true }, status: 'skipped' }
    }

    await this.storeCancelledDetails(
      workflowRun.id,
      {
        stepResults,
        context: this.serializeContext(context),
        logs: [
          ...(workflowRun.logs || []),
          ...run.logs,
          {
            timestamp: now,
            level: 'info',
            message: 'Workflow run cancelled; steps that had not started were skipped'
          }
        ]
      },
      req
    )
    this.logger.info({ workflowRunId: workflowRun.id }, 'Workflow run stopped because it was cancelled')
  }

  /** The part of `finishCancelledRun` that writes; see there. */
  private async storeCancelledDetails(
    runId: number | string,
    details: Record<string, unknown>,
    req: PayloadRequest
  ): Promise<void> {
    if (Object.keys(details).length === 0) {
      return
    }
    try {
      await this.payload.update({ id: runId, collection: 'workflow-runs', data: details, req })
    } catch (error) {
      this.logger.warn({
        error: describeError(error),
        workflowRunId: runId
      }, 'Could not store the last step results of a cancelled workflow run; it stays cancelled')
    }
  }

  /**
   * Store a run as `failed`, falling back to smaller writes when the full one
   * is rejected, and never throw.
   *
   * The write that records a failure can itself fail: the step results may no
   * longer validate (for example a step document was deleted while the run
   * was in progress), or a host hook on `workflow-runs` may reject the data.
   * It is often the very write whose failure ended the run. If that error
   * escaped, the run would stay `running` forever with nothing in the admin
   * UI explaining why, and it would hide the error that actually failed the
   * run from the caller. So, in order:
   * 1. the full write with `details` (step results, context, logs);
   * 2. only `status`, `completedAt` and `error` through the Local API, which
   *    still runs hooks but does not send the data that was rejected;
   * 3. the same three fields straight through the database adapter, which
   *    skips validation and hooks, for when a hook rejects every update.
   * The stored `error` then also says that the details are missing and why.
   * If nothing can be written (the database is unreachable), that is logged
   * and the caller carries on with the original error.
   */
  private async recordRunFailure(
    workflowRunId: number | string,
    errorMessage: string,
    details: Record<string, unknown>,
    req: PayloadRequest
  ): Promise<void> {
    const completedAt = new Date().toISOString()
    let writeError: unknown
    try {
      const data = { ...details, status: 'failed', completedAt, error: errorMessage }
      if (await this.writeUnlessCancelled(workflowRunId, ['running', 'pending'], data, req)) {
        return
      }
      if (await this.isCancelled(workflowRunId, req)) {
        // A cancelled run stays cancelled, whatever went wrong in the steps
        // that were still executing. Their results are stored all the same.
        await this.storeCancelledDetails(workflowRunId, details, req)
        return
      }
      // Neither in progress nor cancelled (a host changed the status, or the
      // run is gone): record the failure as before.
      await this.payload.update({ id: workflowRunId, collection: 'workflow-runs', data, req })
      return
    } catch (error) {
      writeError = error
    }

    if (await this.isCancelled(workflowRunId, req).catch(() => false)) {
      // Cancelled while the write above failed; the fallbacks below write a
      // status unconditionally and would replace it.
      return
    }

    const minimal = {
      status: 'failed',
      completedAt,
      error: `${errorMessage}\n\nThe step results, context and logs of this run could not be stored: ${describeError(writeError)}`
    }
    this.logger.warn({
      workflowRunId,
      error: describeError(writeError)
    }, 'Could not store the details of a failed workflow run; storing only its status and error')

    try {
      await this.payload.update({ id: workflowRunId, collection: 'workflow-runs', data: minimal, req })
      return
    } catch {
      // Reported through the adapter write below, or its own failure.
    }

    try {
      await this.payload.db.updateOne({
        id: workflowRunId,
        collection: 'workflow-runs',
        data: minimal,
        req,
        returning: false
      })
    } catch (error) {
      this.logger.error({
        workflowRunId,
        error: describeError(error),
        runError: errorMessage
      }, 'Could not mark a failed workflow run as failed; it keeps its previous status')
    }
  }

  /**
   * Whether a run that reached its end should be deleted instead of stored,
   * as decided by the workflow's `discardRunWhen` expression.
   *
   * A workflow that polls for work (a scheduled trigger whose step usually
   * finds nothing) would otherwise add a run to the history on every tick and
   * bury the runs that did something. The expression is evaluated against the
   * finished run's context, so it can look at step outputs and states, which
   * a trigger condition cannot: that runs before any step.
   *
   * A run with a failed step is never discarded, also when it completed
   * because of `errorHandling: 'continue'`: failures must stay visible.
   * An expression that cannot be evaluated counts as false, so a mistake in
   * it keeps runs rather than losing them.
   */
  private async shouldDiscardRun(
    workflow: PayloadWorkflow,
    context: ExecutionContext,
    stepResults: StepResult[]
  ): Promise<boolean> {
    const expression = typeof workflow.discardRunWhen === 'string' ? workflow.discardRunWhen.trim() : ''
    if (!expression) {
      return false
    }
    this.warnAboutRemovedFields(workflow, 'discardRunWhen', [expression], context)
    if (stepResults.some((result) => result.status === 'failed')) {
      return false
    }
    return this.evaluateCondition(expression, context)
  }

  /**
   * Delete a finished run that `shouldDiscardRun` selected. Returns false,
   * after logging why, when the delete failed; the caller then stores the run
   * normally, because a run stuck in `running` would be worse than an extra
   * entry in the history.
   */
  private async discardRun(
    workflow: PayloadWorkflow,
    workflowRunId: number | string,
    req: PayloadRequest
  ): Promise<boolean> {
    // Looked up before the run is deleted: SQL adapters clear the jobs'
    // relation to the run when the run goes, after which the jobs can no
    // longer be found by it. Deleted only after the run is gone, so a run
    // that could not be deleted keeps its jobs.
    const stepJobIds = await this.findStepJobIds(workflowRunId, req)
    try {
      await this.payload.delete({ collection: 'workflow-runs', id: workflowRunId, req })
    } catch (error) {
      this.logger.warn({
        workflowRunId,
        workflowId: workflow.id,
        error: error instanceof Error ? error.message : 'Unknown error'
      }, 'Could not delete a workflow run selected by discardRunWhen; keeping it')
      return false
    }
    await this.deleteStepJobs(workflowRunId, stepJobIds, req)
    this.logger.info({
      workflowRunId,
      workflowId: workflow.id
    }, 'Workflow execution completed; run discarded because discardRunWhen was true')
    return true
  }

  /**
   * Ids of the step jobs of a run that are still in `payload-jobs`.
   *
   * Payload deletes a job when it completes, unless the host sets
   * `jobs.deleteJobOnComplete: false`; jobs of failed attempts that were
   * retried are kept either way. Only step jobs carry the
   * `automationWorkflowRun` relation. The job that runs a queued run's steps
   * does not, so the job this code may be running in is never included.
   *
   * Returns an empty list, after logging why, when the lookup fails: the
   * jobs are then left behind, which is harmless.
   */
  private async findStepJobIds(workflowRunId: number | string, req: PayloadRequest): Promise<Array<number | string>> {
    try {
      const { docs } = await this.payload.find({
        collection: 'payload-jobs',
        depth: 0,
        pagination: false,
        req,
        select: {},
        where: { automationWorkflowRun: { equals: workflowRunId } }
      })
      return docs.map((job) => job.id)
    } catch (error) {
      this.logger.warn({
        workflowRunId,
        error: error instanceof Error ? error.message : 'Unknown error'
      }, 'Could not look up the step jobs of a workflow run that is being discarded')
      return []
    }
  }

  /**
   * Delete the step jobs of a discarded run from `payload-jobs`.
   *
   * Left alone, a polling workflow would add jobs on every tick for runs
   * that no longer exist, which defeats the purpose of discarding the run.
   * Best effort: the run is gone already, so a failure is only logged.
   */
  private async deleteStepJobs(
    workflowRunId: number | string,
    jobIds: Array<number | string>,
    req: PayloadRequest
  ): Promise<void> {
    if (jobIds.length === 0) {
      return
    }
    try {
      await this.payload.delete({
        collection: 'payload-jobs',
        req,
        where: { id: { in: jobIds } }
      })
    } catch (error) {
      this.logger.warn({
        workflowRunId,
        error: error instanceof Error ? error.message : 'Unknown error'
      }, 'Could not delete the step jobs of a discarded workflow run')
    }
  }

  /**
   * The result stored for `step` when the run was suspended, if any. Matched
   * like a reusable result: same position, same step document and same slug,
   * so a workflow edited while the run waited runs the changed steps afresh.
   */
  private findStoredResult(
    step: ResolvedStep,
    stored: PreviousStepResult[] | undefined
  ): PreviousStepResult | undefined {
    return stored?.find((candidate) =>
      candidate.stepIndex === step.stepIndex &&
      String(relationId(candidate.step)) === String(step.stepId) &&
      candidate.slug === step.slug
    )
  }

  /**
   * Rebuild the result and the expression context of a step that had already
   * finished (succeeded, failed or skipped) before the run was suspended.
   * Returns undefined for a step that still has to run.
   */
  private restoreStepResult(
    step: ResolvedStep,
    stored: PreviousStepResult,
    context: ExecutionContext
  ): StepResult | undefined {
    if (stored.status !== 'succeeded' && stored.status !== 'failed' && stored.status !== 'skipped') {
      return undefined
    }
    const result: StepResult = {
      step: step.stepId,
      slug: step.slug,
      stepName: step.stepName,
      stepIndex: step.stepIndex,
      status: stored.status,
      startedAt: stored.startedAt ?? undefined,
      completedAt: stored.completedAt ?? undefined,
      duration: stored.duration ?? undefined,
      input: stored.input ?? undefined,
      output: stored.output ?? undefined,
      error: stored.error ?? undefined,
      attempts: stored.attempts ?? undefined,
      retryCount: Math.max(0, (stored.attempts ?? 0) - 1),
      lastError: stored.lastError ?? undefined,
      nextRetryAt: null
    }
    this.setStepContext(context, step, {
      state: result.status,
      ...(result.input !== undefined ? { input: result.input } : {}),
      ...(result.output !== undefined ? { output: result.output } : {}),
      ...(result.error !== undefined ? { error: result.error } : {})
    })
    return result
  }

  /**
   * Pause a queued run whose step has to wait longer for its next attempt
   * than the run may sleep in-process.
   *
   * Instead of holding a job-runner slot for the whole delay, the run is
   * saved with status `pending` and a new `WORKFLOW_RUN_TASK_SLUG` job is
   * queued with Payload's `waitUntil` set to the earliest due retry. When a
   * job runner picks that job up, `executeQueuedRun` continues the run from
   * the stored step results.
   */
  private async suspendForRetry(
    workflowRun: { id: number | string; logs?: unknown[] | null },
    stepResults: StepResult[],
    waiting: StepResult[],
    context: ExecutionContext,
    run: RunState,
    req: PayloadRequest
  ): Promise<boolean> {

    const resumeAt = new Date(Math.min(...waiting.map((result) => new Date(result.nextRetryAt!).getTime())))
    const names = waiting.map((result) => `"${result.stepName}"`).join(', ')

    // Returns false, having queued nothing, when the run was cancelled: the
    // caller then stores the run's last results instead.
    const paused = await this.writeUnlessCancelled(
      workflowRun.id,
      ['running'],
      {
        status: 'pending',
        stepResults,
        context: this.serializeContext(context),
        logs: [
          ...(workflowRun.logs || []),
          ...run.logs,
          {
            timestamp: new Date().toISOString(),
            level: 'info',
            message: `Workflow run paused until ${resumeAt.toISOString()} to retry ${names}`
          }
        ]
      },
      req
    )
    if (!paused) {
      return false
    }
    // No step is in flight here (the batch has settled); closing the run
    // documents that this call of runSteps records nothing further.
    run.closed = true

    const queue = this.config.execution?.queue
    await this.payload.jobs.queue({
      input: { depth: run.chain.depth, workflowRunId: String(workflowRun.id) },
      ...(queue ? { queue } : {}),
      req,
      task: WORKFLOW_RUN_TASK_SLUG,
      waitUntil: resumeAt
    })

    this.logger.info({
      resumeAt: resumeAt.toISOString(),
      steps: waiting.map((result) => result.stepName),
      workflowRunId: workflowRun.id
    }, 'Workflow run paused for a deferred step retry')
    return true
  }
}
