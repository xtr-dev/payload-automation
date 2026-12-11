import type { Payload, PayloadRequest, TaskConfig, TaskHandler } from 'payload'

import { applyStepOutputPolicy, getPolicyPlans } from './field-policy.js'
import { bindStepRunAs, type RunAsMode } from './run-as.js'
import { getSharedState } from './shared-state.js'

/**
 * Hands a step's output from its task handler to the WorkflowExecutor.
 *
 * The executor runs each step as a Payload job and needs the task's output
 * afterwards. Payload's job runner only reports a status, and with the default
 * `jobs.deleteJobOnComplete: true` it deletes the job row (and the output
 * logged in it) before `runByID` returns. So the plugin wraps every task
 * handler: when the executor has registered a slot for the job being run, the
 * wrapper stores the handler's output in it. The same slot tells the wrapper
 * who the step acts as, so it can call the handler with a request for that
 * user.
 *
 * Slots are keyed by Payload instance and job id. The executor keeps a
 * reference to its own slot and only removes the map entry if it still points
 * at that slot, so a job id reused by the database after deletion cannot steal
 * or drop another run's output.
 */

export type StepOutputSlot = {
  captured: boolean
  /**
   * The input the handler is called with instead of the job's stored input.
   * Set when the input holds values that are not stored: a secret-named key
   * of the step's own configuration (`password`, `apiKey`, …) or a
   * credential (a bearer token, an `Authorization` header). The job in
   * `payload-jobs` is queued with a placeholder in their place, and the
   * handler gets the real input here, from memory.
   */
  input?: Record<string, unknown>
  output?: Record<string, unknown>
  /**
   * Who the step acts as (the workflow's "Run as" setting). The slot is the
   * one channel from the executor to the handler of a particular job, so it
   * also carries this in the other direction.
   */
  runAs?: { mode: RunAsMode; user: PayloadRequest['user'] }
}

// Shared between all copies of the plugin in the process: the wrapped handler
// lives in the copy that built the Payload config, while the executor that
// registers the slot can be another copy (see shared-state.ts). With a
// module-level map the handler would look in a different map than the one the
// executor wrote to, and every step output would be lost.
const slotsByPayload = getSharedState(
  'stepOutputSlots',
  () => new WeakMap<Payload, Map<string, StepOutputSlot>>()
)

const WRAPPED = Symbol.for('payload-automation.stepOutputCapture')

/** Registers a slot that the wrapped handler of job `jobId` fills with its output. */
export const expectStepOutput = (
  payload: Payload,
  jobId: number | string,
  runAs?: StepOutputSlot['runAs'],
  input?: StepOutputSlot['input']
): StepOutputSlot => {
  let slots = slotsByPayload.get(payload)
  if (!slots) {
    slots = new Map()
    slotsByPayload.set(payload, slots)
  }
  const slot: StepOutputSlot = { captured: false, input, runAs }
  slots.set(String(jobId), slot)
  return slot
}

/** Removes the slot registered by {@link expectStepOutput}, if it is still the current one. */
export const releaseStepOutput = (payload: Payload, jobId: number | string, slot: StepOutputSlot): void => {
  const slots = slotsByPayload.get(payload)
  if (slots?.get(String(jobId)) === slot) {
    slots.delete(String(jobId))
  }
}

/**
 * Whether the task with this slug has a handler wrapped by
 * {@link withStepOutputCapture}, and so can be handed an input through its
 * slot. A task with a module-path handler, or one added to the config after
 * the plugin ran, cannot: it only ever sees the input stored on its job.
 */
export const canReceiveStepInput = (payload: Payload, taskSlug: string): boolean => {
  const handler = payload.config.jobs?.tasks?.find((task) => task.slug === taskSlug)?.handler
  return typeof handler === 'function' && (handler as unknown as Record<symbol, unknown>)[WRAPPED] === true
}

/**
 * Returns a copy of `task` whose handler records its successful output in the
 * slot registered for the running job. Tasks whose handler is a module path
 * string are returned unchanged; the executor then falls back to reading the
 * output from the job document, which only works while the job still exists.
 */
export const withStepOutputCapture = <T extends TaskConfig<any>>(task: T): T => {
  const handler = task.handler
  if (typeof handler !== 'function' || (handler as unknown as Record<symbol, unknown>)[WRAPPED]) {
    return task
  }

  const wrapped: TaskHandler<any> = async (args) => {
    const slot = slotsByPayload.get(args.req.payload)?.get(String(args.job.id))
    // A step of a workflow that runs as a user gets a request that carries
    // that user (see bindStepRunAs); any other task gets its own request.
    const stepReq = bindStepRunAs(args.req, slot?.runAs)
    const stepArgs = stepReq === args.req ? args : { ...args, req: stepReq }
    let result = await handler(slot?.input ? { ...stepArgs, input: slot.input } : stepArgs)
    // Fields the host keeps from workflows (the field policy) are removed
    // from a document step's output here, before Payload's job runner writes
    // the output into the job's log in `payload-jobs`.
    const output = (result as { output?: unknown } | undefined)?.output
    const plans = output ? getPolicyPlans(args.req.payload, 'stored') : undefined
    if (plans) {
      const cleaned = applyStepOutputPolicy(plans, args.input, output)
      if (cleaned !== output) {
        result = { ...result, output: cleaned } as typeof result
      }
    }
    if (slot && result && result.state !== 'failed') {
      slot.captured = true
      slot.output = (result as { output?: Record<string, unknown> }).output ?? {}
    }
    return result
  }
  Object.defineProperty(wrapped, WRAPPED, { value: true, enumerable: false })

  return { ...task, handler: wrapped }
}
