import type { Payload } from 'payload'
import { describe, expect, it } from 'vitest'

import { resolveStepInput } from '../src/core/expression-engine.js'
import { type ExecutionContext, WorkflowExecutor } from '../src/core/workflow-executor.js'
import type { WorkflowsPluginConfig } from '../src/plugin/config-types.js'

const email = 'editor@example.com'
// A fresh object per use, so every place of a trigger that holds a user is
// checked as a value of its own.
const user = () => ({ id: 7, collection: 'users', email, name: 'Editor' })

/** Builds an executor around a stub Payload that only carries the plugin config. */
const executorWith = (pluginConfig: Partial<WorkflowsPluginConfig>) => {
  const payload = {
    config: { custom: { pluginConfigs: { '@xtr-dev/payload-automation': pluginConfig } } },
  } as unknown as Payload
  const executor = new WorkflowExecutor(payload, {} as Payload['logger'])
  // safeSerialize is what every stored snapshot (triggerData, context, inputs) goes through.
  return (value: unknown) =>
    (executor as unknown as { safeSerialize: (v: unknown) => unknown }).safeSerialize(value)
}

// Hook argument shapes as Payload passes them, plus the trigger fields the plugin adds.
const afterLoginTrigger = () => ({
  type: 'collection',
  collection: 'users',
  req: { method: 'POST', user: user(), payload: {} },
  token: 'session-token-afterLogin',
  user: user(),
})
const afterMeTrigger = () => ({
  type: 'collection',
  collection: 'users',
  req: { user: user() },
  response: { user: user(), token: 'session-token-afterMe', exp: 123 },
})
const afterOperationTrigger = () => ({
  type: 'collection',
  collection: 'users',
  operation: 'login',
  req: { user: user() },
  result: { user: user(), token: 'session-token-afterOperation', exp: 123 },
})
const afterRefreshTrigger = () => ({
  type: 'collection',
  collection: 'users',
  req: { user: user() },
  token: 'session-token-afterRefresh',
  exp: 123,
})

describe('stored workflow run snapshots', () => {
  it('never store session tokens, even without stripUserData', () => {
    const serialize = executorWith({})
    for (const trigger of [afterLoginTrigger(), afterMeTrigger(), afterOperationTrigger(), afterRefreshTrigger()]) {
      const stored = JSON.stringify([serialize(trigger), serialize({ steps: {}, trigger })])
      expect(stored).not.toContain('session-token')
    }
  })

  it('keep user objects by default', () => {
    const stored = executorWith({})(afterMeTrigger()) as {
      req: { user?: unknown }
      response: { user?: unknown }
    }
    expect(stored.req.user).toMatchObject({ email })
    expect(stored.response.user).toMatchObject({ email })
  })

  it('with stripUserData, drop req.user, trigger.user, response.user and result.user', () => {
    const serialize = executorWith({ stripUserData: true })
    for (const trigger of [afterLoginTrigger(), afterMeTrigger(), afterOperationTrigger()]) {
      const stored = JSON.stringify([serialize(trigger), serialize({ steps: {}, trigger })])
      expect(stored).not.toContain(email)
    }
    const kept = serialize(afterMeTrigger()) as { response: { exp?: number } }
    expect(kept.response.exp).toBe(123)
  })

  it('with stripUserData, keep user fields that belong to the document itself', () => {
    const serialize = executorWith({ stripUserData: true })
    const stored = serialize({
      doc: { id: 1, user: { id: 3, email: 'author@example.com' } },
      previousDoc: { id: 1, user: 3 },
      req: { user: user() },
    }) as { doc: { user?: unknown }; previousDoc: { user?: unknown }; req: { user?: unknown } }
    expect(stored.doc.user).toMatchObject({ email: 'author@example.com' })
    expect(stored.previousDoc.user).toBe(3)
    expect(stored.req.user).toBeUndefined()
  })

  it('never store auth secrets, even inside doc and previousDoc', () => {
    // afterChange on an auth collection: previousDoc is read with hidden fields.
    const secrets = {
      _verificationToken: 'secret-verification',
      apiKey: 'secret-api-key',
      apiKeyIndex: 'secret-api-key-index',
      hash: 'secret-hash',
      password: 'secret-password',
      resetPasswordExpiration: '2030-01-01T00:00:00.000Z',
      resetPasswordToken: 'secret-reset',
      salt: 'secret-salt',
    }
    for (const config of [{}, { stripUserData: true }]) {
      const stored = executorWith(config)({
        collection: 'users',
        data: { email, password: 'secret-password' },
        doc: { id: 7, email, ...secrets },
        previousDoc: { id: 7, email, ...secrets },
        req: { user: { ...user(), ...secrets } },
      })
      const json = JSON.stringify(stored)
      expect(json).not.toContain('secret-')
      expect(json).not.toContain('resetPasswordExpiration')
      // The rest of the document is kept.
      expect((stored as { doc: { email?: string } }).doc.email).toBe(email)
    }
  })

  it("keep a document's own token field, while dropping hook-level session tokens", () => {
    const stored = executorWith({})({
      doc: { id: 1, token: 'invite-code' },
      previousDoc: { id: 1, token: 'old-invite-code' },
      response: { token: 'session-token-response' },
      token: 'session-token-top-level',
    }) as { doc: { token?: string }; previousDoc: { token?: string } }
    expect(stored.doc.token).toBe('invite-code')
    expect(stored.previousDoc.token).toBe('old-invite-code')
    expect(JSON.stringify(stored)).not.toContain('session-token')
  })

  it('clean step data without dropping anything else a step needs', () => {
    const payload = {
      config: { custom: { pluginConfigs: { '@xtr-dev/payload-automation': { stripUserData: true } } } },
    } as unknown as Payload
    const executor = new WorkflowExecutor(payload, {} as Payload['logger']) as unknown as {
      sanitizeStepData: (value: unknown) => unknown
    }
    const when = new Date('2030-01-01T00:00:00.000Z')
    const cleaned = executor.sanitizeStepData({
      table: 'kept',
      token: 'invite-code',
      user: user(),
      owner: 5,
      when,
      data: { user: { id: 3 }, hash: 'secret-hash' },
      list: [{ salt: 'secret-salt', name: 'a' }],
    }) as Record<string, unknown>
    expect(cleaned).toEqual({
      table: 'kept',
      token: 'invite-code',
      owner: 5,
      when,
      data: { user: { id: 3 } },
      list: [{ name: 'a' }],
    })
    expect(cleaned.when).toBe(when)
  })

  it('clean an object every time it appears, and survive cycles', () => {
    const executor = new WorkflowExecutor(
      { config: { custom: { pluginConfigs: { '@xtr-dev/payload-automation': {} } } } } as unknown as Payload,
      {} as Payload['logger'],
    ) as unknown as { sanitizeStepData: (value: unknown) => unknown }
    const previousDoc: Record<string, unknown> = { id: 1, hash: 'secret-hash', salt: 'secret-salt' }
    previousDoc.self = previousDoc
    const trigger = { previousDoc }

    const cleaned = executor.sanitizeStepData({ a: previousDoc, b: previousDoc, whole: trigger }) as {
      a: Record<string, unknown>
      b: Record<string, unknown>
      whole: { previousDoc: Record<string, unknown> }
    }

    for (const copy of [cleaned.a, cleaned.b, cleaned.whole.previousDoc]) {
      expect(copy.id).toBe(1)
      expect(copy).not.toHaveProperty('hash')
      expect(copy).not.toHaveProperty('salt')
    }
    // The cycle points at the cleaned copy, never back at the original.
    expect(cleaned.a.self).toBe(cleaned.a)
    expect(cleaned.b).toBe(cleaned.a)
  })

  it('resolve step input the way executeStep does: secrets and, with stripUserData, the user removed', async () => {
    const executor = new WorkflowExecutor(
      {
        config: { custom: { pluginConfigs: { '@xtr-dev/payload-automation': { stripUserData: true } } } },
      } as unknown as Payload,
      {} as Payload['logger'],
    ) as unknown as {
      sanitizeStepData: (value: unknown) => unknown
      stepInputContext: (context: ExecutionContext) => ExecutionContext
    }
    const previousDoc = { id: 1, email, hash: 'secret-hash' }
    const context: ExecutionContext = {
      steps: {},
      trigger: { previousDoc, req: { payloadAPI: 'local', user: { ...user(), hash: 'secret-hash' } }, user: user() },
    }

    const input = executor.sanitizeStepData(
      await resolveStepInput(
        {
          a: '{{trigger.previousDoc}}',
          b: '{{trigger.previousDoc}}',
          req: '{{trigger.req}}',
          whole: '{{trigger}}',
          actor: '{{trigger.req.user}}',
        },
        executor.stepInputContext(context),
      ),
    ) as {
      a: unknown
      actor?: unknown
      b: unknown
      req: unknown
      whole: { previousDoc: unknown; req: unknown; user?: unknown }
    }

    const json = JSON.stringify(input)
    expect(json).not.toContain('secret-')
    expect(input.a).toEqual({ id: 1, email })
    expect(input.b).toEqual({ id: 1, email })
    expect(input.whole.previousDoc).toEqual({ id: 1, email })
    expect(input.req).toEqual({ payloadAPI: 'local' })
    expect(input.whole.req).toEqual({ payloadAPI: 'local' })
    expect(input.whole.user).toBeUndefined()
    expect(input.actor).toBeUndefined()
    // The live context the conditions see is untouched.
    expect(context.trigger.req.user.email).toBe(email)
  })

  it('store an object that appears twice in full both times', () => {
    // A step's context entry sits under its slug and under its display name.
    const entry = { state: 'succeeded', output: { id: 5 } }
    const stored = executorWith({})({ steps: { 'send-email': entry, 'Send email': entry }, trigger: {} }) as {
      steps: Record<string, unknown>
    }
    expect(stored.steps['send-email']).toEqual(entry)
    expect(stored.steps['Send email']).toEqual(entry)
  })

  it('still replace an object that contains itself by a placeholder', () => {
    const doc: Record<string, unknown> = { id: 1 }
    doc.self = doc
    doc.list = [doc]
    expect(executorWith({})({ doc })).toEqual({
      doc: { id: 1, list: ['[Circular Reference]'], self: '[Circular Reference]' },
    })
  })

  it('apply the rules of each place to an object that appears inside and outside the document', () => {
    const shared = { token: 'session-token-shared', title: 'kept' }
    const stored = executorWith({})({ doc: { nested: shared }, response: shared }) as {
      doc: { nested: unknown }
      response: unknown
    }
    // `token` is an ordinary field name inside a document and a session
    // token outside it.
    expect(stored.doc.nested).toEqual(shared)
    expect(stored.response).toEqual({ title: 'kept' })
  })
})
