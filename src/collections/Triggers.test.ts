import { describe, expect, it } from 'vitest'

import { hashWebhookSecret } from '../utils/webhook.js'
import { createTriggersCollection } from './Triggers.js'

// The beforeChange hook is a pure validation function — no db or request
// access — so it's exercised directly rather than through a live Payload
// instance, which this repo has no harness for yet.
const validate = createTriggersCollection({ steps: [] }).hooks?.beforeChange?.[0] as unknown as (args: {
  data: Record<string, unknown>
  operation: 'create' | 'update'
  originalDoc?: Record<string, unknown>
}) => Record<string, unknown>

/**
 * What a refused save tells the client: the field and the message of the
 * ValidationError the hook threw. Payload answers a ValidationError with
 * status 400 and the admin form shows the message under that field.
 */
const refusal = (run: () => unknown): { message: string; path: string } | undefined => {
  try {
    run()
  } catch (error) {
    expect((error as { name?: string }).name).toBe('ValidationError')
    expect((error as { status?: number }).status).toBe(400)
    return (error as { data: { errors: Array<{ message: string; path: string }> } }).data.errors[0]
  }
  return undefined
}

describe('automation-triggers webhookPath validation', () => {
  it('rejects a path containing a slash between segments', () => {
    expect(
      refusal(() => validate({
        data: { type: 'webhook', webhookPath: 'my/webhook', webhookSecret: 'secret' },
        operation: 'create',
      }))
    ).toEqual({ message: 'Webhook path must be a single path segment without whitespace', path: 'webhookPath' })
  })

  it('rejects a path containing whitespace', () => {
    expect(
      refusal(() => validate({
        data: { type: 'webhook', webhookPath: 'my webhook', webhookSecret: 'secret' },
        operation: 'create',
      }))
    ).toEqual({ message: 'Webhook path must be a single path segment without whitespace', path: 'webhookPath' })
  })

  it('accepts a valid single path segment', () => {
    const result = validate({
      data: { type: 'webhook', webhookPath: 'my-webhook', webhookSecret: 'secret' },
      operation: 'create',
    })
    expect(result.webhookPath).toBe('my-webhook')
  })

  it('accepts and normalizes a leading/trailing slash, matching what the webhook endpoint accepts', () => {
    const result = validate({
      data: { type: 'webhook', webhookPath: '/my-webhook/', webhookSecret: 'secret' },
      operation: 'create',
    })
    expect(result.webhookPath).toBe('my-webhook')
  })

  it('rejects a path that is only slashes', () => {
    expect(
      refusal(() => validate({
        data: { type: 'webhook', webhookPath: '///', webhookSecret: 'secret' },
        operation: 'create',
      }))
    ).toEqual({ message: 'Webhook path must be a single path segment without whitespace', path: 'webhookPath' })
  })
})

describe('automation-triggers webhook secret storage', () => {
  const findField = (name: string) =>
    createTriggersCollection({ steps: [] }).fields.find(
      (field) => 'name' in field && field.name === name
    ) as Record<string, any> | undefined

  // Payload's admin UI omits fields the user cannot read, so a read-denied
  // secret field could never be filled in from /admin.
  it('keeps the secret input readable for the admin UI, but virtual and blanked on read', () => {
    const field = findField('webhookSecret')
    expect(field?.access?.read).toBeUndefined()
    expect(field?.virtual).toBe(true)
    expect(field?.hooks?.afterRead?.[0]({ value: 'leaked' })).toBeNull()
  })

  it('stores the hash in a hidden field that clients cannot write', () => {
    const field = findField('webhookSecretHash')
    expect(field?.hidden).toBe(true)
    expect(field?.access?.create()).toBe(false)
    expect(field?.access?.update()).toBe(false)
  })

  it('hashes a submitted secret and drops the plaintext', () => {
    const result = validate({
      data: { type: 'webhook', webhookPath: 'orders', webhookSecret: 's3cret' },
      operation: 'create',
    })
    expect(result.webhookSecretHash).toBe(hashWebhookSecret('s3cret'))
    expect(result).not.toHaveProperty('webhookSecret')
  })

  it('requires a secret when creating a webhook trigger', () => {
    expect(
      refusal(() => validate({ data: { type: 'webhook', webhookPath: 'orders' }, operation: 'create' }))
    ).toEqual({ message: 'Webhook secret is required for webhook triggers', path: 'webhookSecret' })
  })

  it('keeps the stored hash when an update leaves the secret empty', () => {
    const storedHash = hashWebhookSecret('old')
    const result = validate({
      data: { type: 'webhook', webhookPath: 'orders', webhookSecret: '' },
      operation: 'update',
      originalDoc: { type: 'webhook', webhookPath: 'orders', webhookSecretHash: storedHash },
    })
    expect(result.webhookSecretHash ?? storedHash).toBe(storedHash)
  })

  it('rotates the secret on a partial update that only sends a new one', () => {
    const result = validate({
      data: { webhookSecret: 'new' },
      operation: 'update',
      originalDoc: { type: 'webhook', webhookPath: 'orders', webhookSecretHash: hashWebhookSecret('old') },
    })
    expect(result.webhookSecretHash).toBe(hashWebhookSecret('new'))
  })
})
