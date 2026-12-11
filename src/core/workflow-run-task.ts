import type { TaskConfig } from 'payload'

import { getPluginLogger } from '../plugin/logger.js'
import { WORKFLOW_RUN_TASK_SLUG, WorkflowExecutor } from './workflow-executor.js'

/**
 * Job task that runs the steps of a workflow run queued by
 * `WorkflowExecutor.execute` when `execution.mode` is `'queue'`. The plugin
 * registers it only in that mode.
 *
 * A failed workflow is recorded on the `workflow-runs` document and the task
 * still succeeds, so Payload's job retries never re-run steps that may already
 * have had side effects. Retries are left at 0 for the same reason.
 */
export const createWorkflowRunTask = (): TaskConfig<string> => ({
  slug: WORKFLOW_RUN_TASK_SLUG,
  label: 'Run automation workflow',
  inputSchema: [
    {
      name: 'workflowRunId',
      type: 'text',
      required: true,
    },
    {
      // How many workflow runs led to this one (see loop-guard.ts). Stored
      // on the job so the limit on workflows starting workflows also holds
      // when the runs are executed later by a job runner.
      name: 'depth',
      type: 'number',
    },
  ],
  outputSchema: [
    {
      name: 'error',
      type: 'text',
    },
  ],
  retries: 0,
  handler: async ({ input, req }) => {
    const { depth, workflowRunId } = input as { depth?: null | number; workflowRunId: string }
    const logger = getPluginLogger(req.payload)
    const executor = new WorkflowExecutor(req.payload, logger)
    try {
      await executor.executeQueuedRun(workflowRunId, req, depth ?? 0)
      return { output: {} }
    } catch (error) {
      // executeQueuedRun already stored the failure on the run record.
      return { output: { error: error instanceof Error ? error.message : 'Unknown error' } }
    }
  },
})
