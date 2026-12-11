import fs from 'fs'
import os from 'os'
import path from 'path'
import { createLocalReq, getPayload, type Payload, type PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { runScheduledTriggers } from '../../src/core/scheduled-triggers.js'
import { WorkflowExecutor } from '../../src/core/workflow-executor.js'
import { buildTestConfig, noopTask } from './build-test-config.js'

// Stands in for a database adapter `claimUpdate` has no atomic statement
// for: it refuses the way it does for such an adapter, on whatever database
// the tests run on. The plugin's claims must then still work, through their
// conditional `payload.update`.
vi.mock('@xtr-dev/payload-tx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xtr-dev/payload-tx')>()
  return {
    ...actual,
    claimUpdate: () =>
      Promise.reject(
        new actual.AtomicUpdateUnavailableError('claimUpdate: database adapter "custom" is not supported'),
      ),
  }
})

const uniqueId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

type Claim = (runId: number | string, req: PayloadRequest) => Promise<boolean>

describe('claims on a database adapter without an atomic conditional update', () => {
  const dbFile = path.join(os.tmpdir(), `payload-automation-claim-fallback-${uniqueId()}.db`)
  let payload: Payload

  beforeAll(async () => {
    payload = await getPayload({ config: buildTestConfig({ dbFile }), key: uniqueId() })
  })

  afterAll(async () => {
    await payload.destroy()
    for (const suffix of ['', '-shm', '-wal']) {
      fs.rmSync(`${dbFile}${suffix}`, { force: true })
    }
  })

  it('claims a pending run once, and no run that is not pending', async () => {
    const executor = new WorkflowExecutor(payload, payload.logger) as unknown as { claimPendingRun: Claim }
    const workflow = await payload.create({
      collection: 'workflows',
      data: { _status: 'published', name: 'claim test', slug: `claim-${uniqueId()}` },
    })
    const createRun = (status: string) =>
      payload.create({
        collection: 'workflow-runs',
        data: { workflow: workflow.id, status, startedAt: new Date().toISOString(), triggeredBy: 'test' },
      })
    const req = await createLocalReq({}, payload)

    const pending = await createRun('pending')
    expect(await executor.claimPendingRun(pending.id, req)).toBe(true)
    expect(await executor.claimPendingRun(pending.id, req)).toBe(false)
    expect((await payload.findByID({ collection: 'workflow-runs', id: pending.id })).status).toBe('running')

    const completed = await createRun('completed')
    expect(await executor.claimPendingRun(completed.id, req)).toBe(false)
    expect((await payload.findByID({ collection: 'workflow-runs', id: completed.id })).status).toBe('completed')
  })

  it('fires a scheduled trigger once per occurrence and records one it has never seen', async () => {
    const createTrigger = async (lastFiredAt: null | string) => {
      const trigger = await payload.create({
        collection: 'automation-triggers',
        data: { name: `scheduled ${uniqueId()}`, type: 'scheduled', schedule: '0 * * * *' },
      })
      // Leaves the schedule unchanged, so saving does not reset lastFiredAt.
      await payload.update({ collection: 'automation-triggers', id: trigger.id, data: { lastFiredAt } })
      return trigger.id
    }
    const lastFiredAtOf = async (id: number | string) => {
      const stored = (await payload.findByID({ collection: 'automation-triggers', id, depth: 0 })).lastFiredAt
      return stored ? new Date(stored as string).toISOString() : null
    }
    const dueTrigger = await createTrigger('2026-03-02T10:00:00.000Z')
    const unseenTrigger = await createTrigger(null)
    const step = await payload.create({ collection: 'automation-steps', data: { name: 'only', type: noopTask.slug } })
    const workflow = await payload.create({
      collection: 'workflows',
      data: {
        _status: 'published',
        name: 'scheduled workflow',
        slug: `scheduled-${uniqueId()}`,
        triggers: [dueTrigger, unseenTrigger],
        steps: [{ step: step.id, slug: 'only', stepName: 'only' }],
      },
    })
    const now = new Date('2026-03-02T11:00:01.000Z')

    const first = await runScheduledTriggers(payload, { now })
    const second = await runScheduledTriggers(payload, { now })

    expect(first).toMatchObject([{ status: 'triggered', triggerId: dueTrigger, workflowId: workflow.id }])
    expect(second).toEqual([])
    expect(await lastFiredAtOf(dueTrigger)).toBe(now.toISOString())
    expect(await lastFiredAtOf(unseenTrigger)).toBe(now.toISOString())
    const runs = await payload.find({ collection: 'workflow-runs', where: { workflow: { equals: workflow.id } } })
    expect(runs.docs.map((run) => run.status)).toEqual(['completed'])
  })
})
