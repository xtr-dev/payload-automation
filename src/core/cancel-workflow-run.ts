import type { Payload, PayloadRequest } from 'payload'

import {
  AtomicUpdateUnavailableError,
  claimUpdate,
  getTransactionID,
  runAfterCommit
} from '@xtr-dev/payload-tx'

import { getPluginLogger } from '../plugin/logger.js'
import { describeError } from '../utils/describe-error.js'
import { getSharedState } from './shared-state.js'

/**
 * What a run being executed in this process exposes to `cancelWorkflowRun`:
 * a way to tell it, without a database read, that it was cancelled.
 */
export interface CancellableRun {
  /** Called once when the run is cancelled; must not throw. */
  cancel: () => void
}

interface CancelSignals {
  /** Runs this process is executing right now, by run id as text. */
  active: Map<string, Set<CancellableRun>>
  /**
   * When each run was cancelled from this process, by run id as text. Kept
   * for a while after the cancel so that a write the executor had already
   * started (and which may have put the old status back, see
   * `WorkflowExecutor.writeWhileRunning`) is noticed and undone.
   */
  cancelledAt: Map<string, Date>
}

/** How long a cancel is remembered in memory, see `CancelSignals.cancelledAt`. */
const REMEMBER_CANCEL_MS = 60 * 60 * 1000

// Per Payload instance, because run ids are only unique within one database.
// In shared state so that a cancel issued by one copy of the plugin reaches a
// run executed by another copy in the same process (see shared-state.ts).
const signalsByPayload = getSharedState('cancelSignals', () => new WeakMap<Payload, CancelSignals>())

const signalsFor = (payload: Payload): CancelSignals => {
  let signals = signalsByPayload.get(payload)
  if (!signals) {
    signals = { active: new Map(), cancelledAt: new Map() }
    signalsByPayload.set(payload, signals)
  }
  return signals
}

/**
 * Makes a run that this process is executing reachable for `cancelWorkflowRun`.
 * Returns the function that removes it again, to be called when the run ends.
 */
export const registerCancellableRun = (
  payload: Payload,
  runId: number | string,
  run: CancellableRun
): (() => void) => {
  const { active } = signalsFor(payload)
  const key = String(runId)
  const runs = active.get(key) ?? new Set<CancellableRun>()
  runs.add(run)
  active.set(key, runs)
  return () => {
    runs.delete(run)
    if (runs.size === 0) {
      active.delete(key)
    }
  }
}

/**
 * When the run was cancelled from this process, or `undefined`. A run
 * cancelled from another process is only found through its stored status.
 */
export const cancelledInThisProcess = (payload: Payload, runId: number | string): Date | undefined =>
  signalsFor(payload).cancelledAt.get(String(runId))

const signalCancelled = (payload: Payload, runId: number | string, at: Date): void => {
  const signals = signalsFor(payload)
  const now = Date.now()
  for (const [key, cancelledAt] of signals.cancelledAt) {
    if (now - cancelledAt.getTime() > REMEMBER_CANCEL_MS) {
      signals.cancelledAt.delete(key)
    }
  }
  signals.cancelledAt.set(String(runId), at)
  for (const run of signals.active.get(String(runId)) ?? []) {
    run.cancel()
  }
}

export interface CancelWorkflowRunOptions {
  /**
   * The request the cancel belongs to. When it is part of an open database
   * transaction the status change is written in that transaction, so it is
   * rolled back with it. Its `user`, when there is one, is named in the log
   * entry of a run that was cancelled before it started.
   */
  req?: PayloadRequest
}

export interface CancelWorkflowRunResult {
  /** The status the run had when it was cancelled: `pending` or `running`. Only with `status: 'cancelled'`. */
  previousStatus?: 'pending' | 'running'
  /** The id that was passed in. */
  runId: number | string
  /**
   * What the call found:
   * - `cancelled`: the run was pending or running and is now `cancelled`;
   * - `already-cancelled`: the run was cancelled before, nothing changed;
   * - `finished`: the run had already completed or failed, nothing changed;
   * - `not-found`: there is no run with this id.
   */
  status: 'already-cancelled' | 'cancelled' | 'finished' | 'not-found'
}

/** The statuses a run can be cancelled from: it has not reached an end yet. */
const CANCELLABLE = ['pending', 'running'] as const

/**
 * One conditional write that turns the run from `from` into `cancelled`, and
 * tells whether it did. Being one statement, it either happens before the
 * executor's own conditional write that completes or fails the run (which
 * then finds the run cancelled and leaves the status alone), or after it (and
 * then changes nothing).
 */
const claimCancel = async (
  payload: Payload,
  runId: number | string,
  from: (typeof CANCELLABLE)[number],
  at: Date,
  req: PayloadRequest | undefined
): Promise<boolean> => {
  try {
    return await claimUpdate(payload, {
      id: runId,
      collection: 'workflow-runs',
      onlyIf: { status: from },
      req,
      set: { completedAt: at, status: 'cancelled' }
    })
  } catch (error) {
    if (!(error instanceof AtomicUpdateUnavailableError)) {
      throw error
    }
  }
  // A database adapter `claimUpdate` does not know. Payload reads the matching
  // ids and then updates each, so a run that ends between the two is
  // overwritten; that is the best this adapter allows.
  const updated = await payload.update({
    collection: 'workflow-runs',
    data: { completedAt: at.toISOString(), status: 'cancelled' },
    depth: 0,
    req,
    where: { and: [{ id: { equals: runId } }, { status: { equals: from } }] }
  })
  return updated.docs.length > 0
}

const describeUser = (req: PayloadRequest | undefined): string => {
  const user = req?.user as { collection?: string; id?: number | string } | null | undefined
  return user?.id === undefined ? '' : ` by ${user.collection ?? 'user'} ${String(user.id)}`
}

/**
 * Cancels a workflow run that has not finished: sets its status to
 * `cancelled` and stops it from starting anything further.
 *
 * - A `pending` run (queued, or waiting for a step's retry) never starts: the
 *   job that would run it finds the run cancelled and does nothing.
 * - A `running` run stops after the steps that are executing right now. A
 *   step cannot be interrupted, so those steps finish, have their effect and
 *   get their result stored on the run; a failed attempt is not retried, no
 *   later step starts, and the steps that never ran are stored as `skipped`.
 *   The run stays `cancelled` whatever those last steps do.
 *
 * The call does not wait for running steps: it returns as soon as the status
 * is stored. It never throws because of the state the run is in; see
 * `CancelWorkflowRunResult.status`. It throws when the database fails.
 *
 * With a `req` that is part of an open transaction the status is written in
 * that transaction. A run executing in this process is told after the commit;
 * a rollback leaves the run as it was.
 *
 * No access control is applied: like the other functions for use from code,
 * it trusts its caller.
 */
export const cancelWorkflowRun = async (
  payload: Payload,
  runId: number | string,
  options: CancelWorkflowRunOptions = {}
): Promise<CancelWorkflowRunResult> => {
  const { req } = options
  const logger = getPluginLogger(payload)
  const at = new Date()

  // A run can move between the two cancellable statuses while this runs
  // (a job runner claims it, or it is paused for a retry), so a failed claim
  // is followed by a read, and a run that is still cancellable is tried again.
  for (let attempt = 0; attempt < 5; attempt++) {
    for (const from of CANCELLABLE) {
      if (!(await claimCancel(payload, runId, from, at, req))) {
        continue
      }

      const transactionID = req ? await getTransactionID(payload, req) : undefined
      if (transactionID === undefined) {
        signalCancelled(payload, runId, at)
      } else {
        // Until the commit the run is not cancelled for anyone else, and a
        // rollback undoes the status, so the run in this process may only be
        // stopped once the commit happened.
        runAfterCommit(payload, transactionID, () => {
          signalCancelled(payload, runId, at)
          return Promise.resolve()
        })
      }

      if (from === 'pending') {
        // Nothing executes a pending run, so nothing else writes to it and
        // the reason can be added to its log here. A running run gets the
        // entry from its executor, together with its last step results.
        try {
          const run = await payload.findByID({ id: runId, collection: 'workflow-runs', depth: 0, req })
          await payload.update({
            id: runId,
            collection: 'workflow-runs',
            data: {
              logs: [
                ...((run.logs as unknown[] | null | undefined) ?? []),
                {
                  level: 'info',
                  message: `Workflow run cancelled${describeUser(req)} before it started`,
                  timestamp: at.toISOString()
                }
              ]
            },
            depth: 0,
            req
          })
        } catch (error) {
          logger.warn({
            error: describeError(error),
            workflowRunId: runId
          }, 'Cancelled a workflow run but could not add that to its log')
        }
      }

      logger.info({ previousStatus: from, workflowRunId: runId }, `Workflow run cancelled${describeUser(req)}`)
      return { previousStatus: from, runId, status: 'cancelled' }
    }

    const found = await payload.find({
      collection: 'workflow-runs',
      depth: 0,
      limit: 1,
      pagination: false,
      req,
      where: { id: { equals: runId } }
    })
    const status = found.docs[0]?.status as string | undefined
    if (status === undefined) {
      return { runId, status: 'not-found' }
    }
    if (status === 'cancelled') {
      return { runId, status: 'already-cancelled' }
    }
    if (!(CANCELLABLE as readonly string[]).includes(status)) {
      return { runId, status: 'finished' }
    }
  }

  throw new Error(`Workflow run ${String(runId)} kept changing between pending and running and could not be cancelled`)
}
