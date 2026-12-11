import fs from 'fs'
import os from 'os'
import path from 'path'
import { type Config, getPayload, type Payload, type TaskConfig } from 'payload'
import { afterEach, describe, expect, it } from 'vitest'

import { buildTestConfig, noopTask } from './build-test-config.js'

const uniqueId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

const removeDbFile = (dbFile: string) => {
  for (const suffix of ['', '-shm', '-wal']) {
    const file = `${dbFile}${suffix}`
    if (fs.existsSync(file)) {
      fs.rmSync(file)
    }
  }
}

/** A task that belongs to the host (or to another plugin), not to the workflows plugin. */
const hostTask: TaskConfig<string> = {
  slug: 'host-task',
  label: 'Host task',
  handler: () => Promise.resolve({ output: { from: 'host' }, state: 'succeeded' }),
}

/** A plugin that adds `hostTask` the way plugins usually do: by replacing `jobs` with a copy. */
const addHostTask = (config: Config): Config => ({
  ...config,
  jobs: { ...config.jobs, tasks: [...(config.jobs?.tasks ?? []), hostTask] },
})

/** A plugin that sets a `jobs` option and leaves `tasks` out altogether. */
const setJobsWithoutTasks = (config: Config): Config => ({
  ...config,
  jobs: { ...config.jobs, deleteJobOnComplete: false } as Config['jobs'],
})

type Shape = {
  extraPlugins?: Config['plugins']
  /** Slugs of host tasks that must still be registered next to the plugin's step type. */
  hostTasks?: string[]
  jobs?: Config['jobs']
  /** Host settings that must still be on the built config. */
  kept?: Record<string, unknown>
  prePlugins?: Config['plugins']
}

const autoRun = [{ cron: '* * * * *', queue: 'default' }]

const shapes: Array<[string, Shape]> = [
  ['no jobs config', {}],
  [
    'a jobs config without a tasks array',
    { jobs: { autoRun, deleteJobOnComplete: false } as Config['jobs'], kept: { autoRun, deleteJobOnComplete: false } },
  ],
  [
    'a jobs config with host tasks',
    { hostTasks: [hostTask.slug], jobs: { deleteJobOnComplete: false, tasks: [hostTask] }, kept: { deleteJobOnComplete: false } },
  ],
  [
    'a plugin listed before it that sets jobs without tasks',
    { kept: { deleteJobOnComplete: false }, prePlugins: [setJobsWithoutTasks] },
  ],
  ['a plugin listed before it that adds a task', { hostTasks: [hostTask.slug], prePlugins: [addHostTask] }],
  ['a plugin listed after it that adds a task', { extraPlugins: [addHostTask], hostTasks: [hostTask.slug] }],
]

describe('registering step types in the host jobs config', () => {
  let dbFile: string
  let payload: Payload | undefined

  afterEach(async () => {
    if (payload) {
      await payload.destroy()
      payload = undefined
    }
    removeDbFile(dbFile)
  })

  it.each(shapes)('runs a step when the host has %s', async (_label, shape) => {
    dbFile = path.join(os.tmpdir(), `payload-automation-jobs-shape-${uniqueId()}.db`)
    payload = await getPayload({
      config: buildTestConfig({
        dbFile,
        extraPlugins: shape.extraPlugins,
        jobs: shape.jobs,
        prePlugins: shape.prePlugins,
      }),
      key: uniqueId(),
    })

    const slugs = (payload.config.jobs?.tasks ?? []).map((task) => task.slug)
    expect(slugs).toContain(noopTask.slug)
    for (const slug of shape.hostTasks ?? []) {
      expect(slugs).toContain(slug)
    }
    expect(payload.config.jobs).toMatchObject(shape.kept ?? {})

    const trigger = await payload.create({
      collection: 'automation-triggers',
      data: { name: 'posts afterChange', type: 'collection-hook', collectionSlug: 'posts', hook: 'afterChange' },
    })
    const step = await payload.create({ collection: 'automation-steps', data: { name: 'noop', type: noopTask.slug } })
    await payload.create({
      collection: 'workflows',
      data: {
        _status: 'published',
        name: 'jobs shape',
        slug: `jobs-shape-${uniqueId()}`,
        steps: [{ slug: 'noop', step: step.id, stepName: 'noop' }],
        triggers: [trigger.id],
      },
    })

    await payload.create({ collection: 'posts', data: {} })

    const { docs } = await payload.find({ collection: 'workflow-runs', depth: 0 })
    expect(docs).toHaveLength(1)
    const run = docs[0] as unknown as { error?: string; status: string; stepResults?: Array<{ error?: string; status: string }> }
    expect(run.stepResults?.map((result) => result.error ?? result.status)).toEqual(['succeeded'])
    expect(run.status).toBe('completed')
  })
})
