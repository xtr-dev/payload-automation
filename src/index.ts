// Main export contains only types and client-safe utilities
// Server-side functions are exported via '@xtr-dev/payload-automation/server'

export type {
  ExecutionContext,
  PayloadWorkflow as Workflow,
  ResolvedStep,
  StepResult,
  WorkflowJobMeta
} from './core/workflow-executor.js'

// The shapes triggerCustomWorkflow actually accepts and returns, re-exported
// type-only so the main entry stays free of server runtime code
export type {
  CustomTriggerOptions,
  TriggerResult
} from './core/trigger-custom-workflow.js'

// Pure types only - completely safe for client bundling
export type {
  SeedWorkflow
} from './types/index.js'

// Re-export the full plugin config type from server exports
export type { FieldPolicyRule, WorkflowsPluginConfig } from './plugin/config-types.js'

export type { RunAsMode, StepRunAs } from './core/run-as.js'

// Server-side functions are NOT re-exported here to avoid bundling issues
// Import server-side functions from the /server export instead

// Server functions and plugin should be imported from '/server':
// import { workflowsPlugin } from '@xtr-dev/payload-automation/server'
// UI components should be imported from '/client':
// import { StatusCell } from '@xtr-dev/payload-automation/client'
