import { beforeEach, describe, expect, it, vi } from 'vitest'

// WorkflowExecutor talks to a real Payload/db instance internally (payload.create
// for workflow-runs, step resolution, etc.), which this harness has no Payload
// instance to back. The endpoint's own job — auth, path matching, secret
// redaction — is fully exercised by controlling what WorkflowExecutor does
// without executing it for real, so it is mocked at the module boundary.
const { executeMock, evaluateConditionMock, WorkflowExecutorMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  evaluateConditionMock: vi.fn(),
  WorkflowExecutorMock: vi.fn(),
}))

vi.mock('../core/workflow-executor.js', () => ({
  WorkflowExecutor: WorkflowExecutorMock,
}))

const { webhookEndpoint } = await import('./webhook-endpoint.js')
const { hashWebhookSecret } = await import('../utils/webhook.js')

const webhookTrigger = {
  id: 't1',
  name: 'Order webhook',
  condition: null,
  type: 'webhook',
  webhookPath: 'orders',
  webhookSecretHash: hashWebhookSecret('correct-secret'),
}

const matchingWorkflow = {
  id: 'w1',
  name: 'Order workflow',
  enabled: true,
  steps: [],
  triggers: [{ id: 't1' }],
}

function createMockPayload(overrides: { triggers?: unknown[]; workflows?: unknown[] } = {}) {
  const find = vi.fn(({ collection }: { collection: string }) => {
    if (collection === 'automation-triggers') {
      return { docs: overrides.triggers ?? [] }
    }
    if (collection === 'workflows') {
      return { docs: overrides.workflows ?? [] }
    }
    throw new Error(`Unexpected collection queried in test: ${collection}`)
  })
  // The endpoint logs through a child of Payload's logger; the stub hands
  // itself out as that child so the tests can still inspect the calls.
  const logger = { child: () => logger, debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() }
  return { find, logger }
}

function createRequest({
  headers = {},
  payload,
  webhookPath,
}: {
  headers?: Record<string, string>
  payload: ReturnType<typeof createMockPayload>
  webhookPath?: string
}) {
  const headerMap = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))
  return {
    headers: { get: (name: string) => headerMap.get(name.toLowerCase()) ?? null },
    json: () => null,
    payload,
    routeParams: webhookPath === undefined ? {} : { webhookPath },
    url: 'http://localhost/api/automation/webhooks/orders',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
}

beforeEach(() => {
  executeMock.mockReset().mockResolvedValue(undefined)
  evaluateConditionMock.mockReset().mockResolvedValue(true)
  // A `function`, not an arrow function: the endpoint calls the mock with
  // `new`, and vitest runs the implementation as a constructor in that case,
  // which an arrow function cannot be.
  WorkflowExecutorMock.mockReset().mockImplementation(function () {
    return {
      evaluateCondition: evaluateConditionMock,
      execute: executeMock,
    }
  })
})

describe('webhookEndpoint', () => {
  it('returns 404 when no webhook path segment is present', async () => {
    const payload = createMockPayload()
    const res = await webhookEndpoint.handler(createRequest({ payload, webhookPath: undefined }))

    expect(res.status).toBe(404)
    expect(payload.find).not.toHaveBeenCalled()
  })

  it('returns 404 when the path matches no webhook trigger', async () => {
    const payload = createMockPayload({ triggers: [] })
    const res = await webhookEndpoint.handler(
      createRequest({ payload, webhookPath: 'unknown-path' })
    )

    expect(res.status).toBe(404)
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('returns 401 and runs nothing when no secret is provided', async () => {
    const payload = createMockPayload({ triggers: [webhookTrigger] })
    const res = await webhookEndpoint.handler(createRequest({ payload, webhookPath: 'orders' }))

    expect(res.status).toBe(401)
    expect(executeMock).not.toHaveBeenCalled()
    expect(payload.find).toHaveBeenCalledTimes(1)
    expect(payload.find).not.toHaveBeenCalledWith(expect.objectContaining({ collection: 'workflows' }))
  })

  it('returns 401 and runs nothing when the secret is wrong', async () => {
    const payload = createMockPayload({ triggers: [webhookTrigger] })
    const res = await webhookEndpoint.handler(
      createRequest({
        headers: { 'x-webhook-secret': 'wrong-secret' },
        payload,
        webhookPath: 'orders',
      })
    )

    expect(res.status).toBe(401)
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('returns 200 and triggers the workflow when the secret header matches', async () => {
    const payload = createMockPayload({
      triggers: [webhookTrigger],
      workflows: [matchingWorkflow],
    })
    const res = await webhookEndpoint.handler(
      createRequest({
        headers: { 'x-webhook-secret': 'correct-secret' },
        payload,
        webhookPath: 'orders',
      })
    )
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(executeMock).toHaveBeenCalledTimes(1)
    expect(body.workflows).toEqual([
      { status: 'triggered', workflowId: 'w1', workflowName: 'Order workflow' },
    ])
  })

  it('returns 200 when the secret is provided as an Authorization bearer token', async () => {
    const payload = createMockPayload({
      triggers: [webhookTrigger],
      workflows: [matchingWorkflow],
    })
    const res = await webhookEndpoint.handler(
      createRequest({
        headers: { authorization: 'Bearer correct-secret' },
        payload,
        webhookPath: 'orders',
      })
    )

    expect(res.status).toBe(200)
    expect(executeMock).toHaveBeenCalledTimes(1)
  })

  it('never hands the webhook secret to the run context or the executed trigger', async () => {
    const payload = createMockPayload({
      triggers: [webhookTrigger],
      workflows: [matchingWorkflow],
    })
    await webhookEndpoint.handler(
      createRequest({
        headers: { 'x-webhook-secret': 'correct-secret' },
        payload,
        webhookPath: 'orders',
      })
    )

    expect(executeMock).toHaveBeenCalledTimes(1)
    const [, context, , firedTrigger] = executeMock.mock.calls[0]

    expect(context.trigger.firedTrigger.webhookSecretHash).toBeUndefined()
    expect(firedTrigger.webhookSecretHash).toBeUndefined()
    expect(JSON.stringify(executeMock.mock.calls[0])).not.toContain(webhookTrigger.webhookSecretHash)
  })

  it('looks the trigger up by path in the query instead of filtering a fetched page', async () => {
    const payload = createMockPayload({ triggers: [webhookTrigger], workflows: [matchingWorkflow] })
    await webhookEndpoint.handler(
      createRequest({
        headers: { 'x-webhook-secret': 'correct-secret' },
        payload,
        webhookPath: '/orders/',
      })
    )

    const triggerQuery = payload.find.mock.calls[0][0] as Record<string, any>
    expect(triggerQuery.collection).toBe('automation-triggers')
    expect(triggerQuery.pagination).toBe(false)
    expect(triggerQuery).not.toHaveProperty('limit')
    expect(triggerQuery.showHiddenFields).toBe(true)
    expect(triggerQuery.where.and).toContainEqual({
      webhookPath: { in: ['orders', '/orders', 'orders/', '/orders/'] },
    })

    const workflowQuery = payload.find.mock.calls[1][0] as Record<string, any>
    expect(workflowQuery.collection).toBe('workflows')
    expect(workflowQuery.pagination).toBe(false)
    expect(workflowQuery).not.toHaveProperty('limit')
  })
})
