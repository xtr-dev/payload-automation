import type { Cron } from 'croner'
import type { Payload, PayloadRequest, TaskConfig, Where } from 'payload'

import { AtomicUpdateUnavailableError, claimUpdate, deferUntilCommitted } from '@xtr-dev/payload-tx'
import { createLocalReq } from 'payload'

import type { ExecutionContext, PayloadWorkflow } from './workflow-executor.js'

import { getPluginConfig } from '../plugin/get-plugin-config.js'
import { getPluginLogger } from '../plugin/logger.js'
import { parseSchedule } from '../utils/schedule.js'
import { transactionEndedMessage } from './transaction-ended.js'
import { WorkflowExecutor } from './workflow-executor.js'
import { NOT_A_DRAFT } from './workflow-status.js'

/**
 * Slug of the job task that fires due `scheduled` triggers. The plugin
 * registers it with a Payload `schedule`, so Payload's scheduler queues it on
 * every tick (see `scheduledTriggers` in the plugin options).
 */
export const SCHEDULED_TRIGGERS_TASK_SLUG = 'automation-scheduled-triggers'

/** Default cadence at which due scheduled triggers are looked for: every minute. */
export const DEFAULT_SCHEDULED_TRIGGERS_TICK = '* * * * *'

/**
 * Upper bound on the occurrences walked to find the latest one that passed
 * while no tick ran. Only affects the reported `trigger.scheduledAt` after
 * very long downtime with a very frequent schedule: the trigger still fires
 * exactly once either way.
 */
const MAX_MISSED_OCCURRENCES_WALKED = 10_000

interface ScheduledTriggerDoc {
  condition?: null | string
  id: number | string
  lastFiredAt?: null | string
  name?: string
  schedule?: null | string
  timezone?: null | string
}

export interface ScheduledTriggerResult {
  /**
   * Only on a deferred result (`deferred: true`). Settles when the transaction
   * of the `req` that was passed in has ended: resolves to the result of the
   * run after the commit, or to `null` when the transaction was rolled back
   * or its commit failed (no run was started or stored). Never rejects.
   */
  completion?: Promise<null | ScheduledTriggerResult>
  /**
   * `true` when `runScheduledTriggers` was called with a `req` that is part
   * of an open database transaction (and the plugin runs workflows inline).
   * The steps cannot run inside that transaction, so the run is created and
   * executed when it commits, and not at all when it is rolled back; the
   * trigger's claim is rolled back with it, so the occurrence fires again on
   * a later tick. `status` is `'triggered'`, there is no `runId` yet, and
   * `completion` gives the outcome.
   */
  deferred?: boolean
  /**
   * `true` when the run finished and was deleted from `workflow-runs`
   * because the workflow's `discardRunWhen` expression was true. `runId` then
   * refers to a run that is no longer stored.
   */
  discarded?: boolean
  error?: string
  /** Id of the `workflow-runs` record, when one was created. */
  runId?: number | string
  status: 'failed' | 'skipped' | 'triggered'
  triggerId: number | string
  workflowId: number | string
}

export interface RunScheduledTriggersOptions {
  /**
   * The time to evaluate schedules against. Defaults to the current time;
   * tests pass a fixed value.
   */
  now?: Date
  /**
   * Request the workflows run with. Defaults to a local request without a
   * user, like the one Payload's job runner passes to tasks.
   *
   * When the request is part of an open database transaction, the workflows
   * start once that transaction has committed; see
   * `ScheduledTriggerResult.deferred`.
   */
  req?: PayloadRequest
}

/** Latest occurrence of `cron` that is at or after `first` and not after `now`. */
const latestOccurrence = (cron: Cron, first: Date, now: Date): Date => {
  let latest = first
  for (let i = 0; i < MAX_MISSED_OCCURRENCES_WALKED; i++) {
    const next = cron.nextRun(latest)
    if (!next || next.getTime() > now.getTime()) {
      break
    }
    latest = next
  }
  return latest
}

/**
 * Atomically sets `lastFiredAt` to `now` on a trigger, but only while it still
 * holds `previous`, the value the tick read (`null` for a trigger the
 * scheduler has never seen). Returns `false` when it holds anything else:
 * another tick (in this process or another instance) got there first, or the
 * trigger was saved with a new schedule in the meantime, which starts its
 * occurrences from the save time.
 *
 * Every tick that read the same `lastFiredAt` computes the same due
 * occurrence, and the first claim moves `lastFiredAt` away from the value
 * they all compare with, so exactly one of them wins. The comparison is on
 * the stored moment, not on how the database wrote it down.
 *
 * `claimUpdate` does this in one conditional statement on Postgres, SQLite
 * and MongoDB, inside the request's transaction when it has one. For any
 * other adapter it has no atomic statement and says so; the claim then falls
 * back to a conditional `payload.update`, which reads before it writes and
 * is therefore best-effort under concurrency.
 */
const claimTrigger = async (
  payload: Payload,
  req: PayloadRequest,
  triggerId: number | string,
  previous: null | string,
  now: Date
): Promise<boolean> => {
  try {
    return await claimUpdate(payload, {
      id: triggerId,
      collection: 'automation-triggers',
      onlyIf: { lastFiredAt: previous },
      req,
      set: { lastFiredAt: now },
    })
  } catch (error) {
    if (!(error instanceof AtomicUpdateUnavailableError)) {
      throw error
    }
  }

  const where: Where = {
    and: [{ id: { equals: triggerId } }, { lastFiredAt: { equals: previous } }],
  }
  const claimed = await payload.update({
    collection: 'automation-triggers',
    data: { lastFiredAt: now.toISOString() },
    req,
    where,
  })
  if (claimed.errors.length > 0) {
    throw new Error(
      `Could not claim scheduled trigger ${String(triggerId)}: ${claimed.errors.map((e) => e.message).join('; ')}`
    )
  }
  return claimed.docs.length > 0
}

const relationIds = (value: unknown): (number | string)[] =>
  Array.isArray(value)
    ? value.map((item) =>
        typeof item === 'object' && item !== null ? (item as { id: number | string }).id : (item as number | string)
      )
    : []

/**
 * Fires every `scheduled` trigger whose next occurrence after its
 * `lastFiredAt` is at or before `now`, running each enabled workflow that
 * references it through the `WorkflowExecutor`, like hook and webhook
 * triggers do.
 *
 * Semantics:
 * - Each due trigger is claimed before anything runs (see `claimTrigger`), so
 *   overlapping ticks and multiple server instances fire an occurrence once.
 *   Firing is at-most-once: a crash between the claim and the run loses that
 *   occurrence rather than repeating it.
 * - Occurrences missed while no tick ran (downtime, a stopped job runner)
 *   fire once in total, not once per occurrence; `trigger.scheduledAt` is the
 *   latest missed occurrence.
 * - A trigger without `lastFiredAt` (saved before this field existed, or
 *   written around the collection hooks) is not backfilled: the first tick
 *   records the current time and only later occurrences fire. Saving a
 *   trigger with a new schedule sets `lastFiredAt` to the save time for the
 *   same reason.
 * - Occurrences are consumed even when no enabled workflow uses the trigger
 *   or its condition is false, so enabling a workflow later does not fire it
 *   for occurrences that passed while it was disabled.
 */
export const runScheduledTriggers = async (
  payload: Payload,
  options: RunScheduledTriggersOptions = {}
): Promise<ScheduledTriggerResult[]> => {
  const now = options.now ?? new Date()
  const logger = getPluginLogger(payload)
  const req = options.req ?? (await createLocalReq({}, payload))

  const { docs } = await payload.find({
    collection: 'automation-triggers',
    depth: 0,
    pagination: false,
    req,
    where: { type: { equals: 'scheduled' } },
  })
  const triggers = docs as unknown as ScheduledTriggerDoc[]

  const results: ScheduledTriggerResult[] = []
  const firing: Array<{ context: ExecutionContext; trigger: ScheduledTriggerDoc }> = []

  for (const trigger of triggers) {
    if (!trigger.schedule) {
      continue
    }

    let cron: Cron
    try {
      cron = parseSchedule(trigger.schedule, trigger.timezone)
    } catch (error) {
      logger.warn(
        {
          error: error instanceof Error ? error.message : 'Unknown error',
          schedule: trigger.schedule,
          triggerId: trigger.id,
        },
        'Skipping scheduled trigger with an invalid cron expression'
      )
      continue
    }

    try {
      if (!trigger.lastFiredAt) {
        await claimTrigger(payload, req, trigger.id, null, now)
        continue
      }

      const due = cron.nextRun(new Date(trigger.lastFiredAt))
      if (!due || due.getTime() > now.getTime()) {
        continue
      }

      if (!(await claimTrigger(payload, req, trigger.id, trigger.lastFiredAt, now))) {
        logger.debug({ triggerId: trigger.id }, 'Scheduled trigger was already fired by another tick, or changed since this tick read it')
        continue
      }

      const scheduledAt = latestOccurrence(cron, due, now)
      firing.push({
        context: {
          steps: {},
          trigger: {
            type: 'scheduled',
            firedAt: now.toISOString(),
            firedTrigger: trigger,
            previousFiredAt: trigger.lastFiredAt,
            schedule: trigger.schedule,
            scheduledAt: scheduledAt.toISOString(),
            timezone: trigger.timezone ?? null,
            triggeredAt: now.toISOString(),
          },
        },
        trigger,
      })
    } catch (error) {
      logger.error(
        {
          error: error instanceof Error ? error.message : 'Unknown error',
          triggerId: trigger.id,
        },
        'Failed to claim scheduled trigger'
      )
    }
  }

  if (firing.length === 0) {
    return results
  }

  const { docs: workflows } = await payload.find({
    collection: 'workflows',
    depth: 2,
    pagination: false,
    req,
    // A draft workflow does not run (see workflow-status.ts). Like for a
    // disabled workflow, the occurrence is consumed all the same.
    where: {
      and: [
        { enabled: { equals: true } },
        { triggers: { in: firing.map(({ trigger }) => trigger.id) } },
        NOT_A_DRAFT,
      ],
    },
  })

  const executor = new WorkflowExecutor(payload, logger)
  const queued = getPluginConfig(payload).execution?.mode === 'queue'

  for (const { context, trigger } of firing) {
    for (const workflow of workflows) {
      if (!relationIds(workflow.triggers).some((id) => String(id) === String(trigger.id))) {
        continue
      }

      if (trigger.condition) {
        try {
          if (!(await executor.evaluateCondition(trigger.condition, context))) {
            logger.debug(
              { triggerId: trigger.id, workflowId: workflow.id },
              'Scheduled workflow skipped due to unmet trigger condition'
            )
            results.push({ status: 'skipped', triggerId: trigger.id, workflowId: workflow.id })
            continue
          }
        } catch (error) {
          logger.error(
            {
              error: error instanceof Error ? error.message : 'Unknown error',
              triggerId: trigger.id,
              workflowId: workflow.id,
            },
            'Failed to evaluate scheduled trigger condition'
          )
          results.push({
            error: 'Failed to evaluate trigger condition',
            status: 'failed',
            triggerId: trigger.id,
            workflowId: workflow.id,
          })
          continue
        }
      }

      const runWorkflow = async (runReq: PayloadRequest): Promise<ScheduledTriggerResult> => {
        let runId: number | string | undefined
        let discarded = false
        try {
          runId = await executor.execute(workflow as unknown as PayloadWorkflow, context, runReq, trigger, {
            onRunCreated: (id) => {
              runId = id
            },
            onRunDiscarded: () => {
              discarded = true
            },
          })
          return {
            ...(discarded ? { discarded } : {}),
            runId,
            status: 'triggered',
            triggerId: trigger.id,
            workflowId: workflow.id,
          }
        } catch (error) {
          logger.error(
            {
              error: error instanceof Error ? error.message : 'Unknown error',
              triggerId: trigger.id,
              workflowId: workflow.id,
            },
            'Scheduled workflow execution failed'
          )
          return {
            error: error instanceof Error ? error.message : 'Unknown error',
            runId,
            status: 'failed',
            triggerId: trigger.id,
            workflowId: workflow.id,
          }
        }
      }

      // Inline steps cannot run inside the caller's open transaction (see
      // deferUntilCommitted), so the workflow then starts after its commit.
      // A queued run is only recorded here, and is stored or rolled back
      // together with the trigger's claim.
      if (queued) {
        results.push(await runWorkflow(req))
        continue
      }
      const deferral = await deferUntilCommitted(payload, req, runWorkflow)
      if (deferral.status === 'deferred') {
        results.push({
          completion: deferral.completion,
          deferred: true,
          status: 'triggered',
          triggerId: trigger.id,
          workflowId: workflow.id,
        })
      } else if (deferral.status === 'no-transaction') {
        results.push(await runWorkflow(req))
      } else {
        // The caller's transaction ended after the trigger was claimed in
        // it. If it was rolled back, so was the claim, and the occurrence
        // fires on a later tick; running the workflow now as well would fire
        // it twice. How it ended can no longer be told, so the workflow is
        // not started (see transactionEndedMessage).
        const error = transactionEndedMessage(`Workflow ${String(workflow.id)}`)
        logger.error(
          { error, triggerId: trigger.id, workflowId: workflow.id },
          'Scheduled workflow execution failed'
        )
        results.push({ error, status: 'failed', triggerId: trigger.id, workflowId: workflow.id })
      }
    }
  }

  logger.info(
    { firedTriggers: firing.length, workflowRuns: results.length },
    'Scheduled triggers processed'
  )

  return results
}

/**
 * Job task that fires due scheduled triggers. Registered by the plugin with
 * `schedule: [{ cron: tick, queue }]`, so Payload's scheduler queues it once
 * per tick; the host's job runner then runs it.
 *
 * Workflow failures are recorded on their `workflow-runs` records and the
 * task still succeeds. Retries stay at 0: the claim already consumed the
 * occurrences, so a retry would have nothing to fire anyway.
 */
export const createScheduledTriggersTask = (tick: string, queue: string): TaskConfig<string> => ({
  slug: SCHEDULED_TRIGGERS_TASK_SLUG,
  handler: async ({ req }) => {
    const results = await runScheduledTriggers(req.payload, { req })
    return { output: { workflowRuns: results.length } }
  },
  label: 'Fire scheduled automation triggers',
  outputSchema: [{ name: 'workflowRuns', type: 'number' }],
  retries: 0,
  schedule: [{ cron: tick, queue }],
})
