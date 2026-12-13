import fs from 'fs'
import os from 'os'
import path from 'path'
import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { getPayload, handleEndpoints, type Payload, type SanitizedConfig } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hashWebhookSecret } from '../../src/utils/webhook.js'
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

// A value that cannot occur by accident in a response, so searching the
// serialized response for it is a sound check that the secret is not there.
const SECRET = 'whsec_7f3a91c2e5_first'
const ROTATED_SECRET = 'whsec_b08d44aa17_second'

type RestError = { data?: { errors?: Array<{ message: string; path: string }> }; message: string; name?: string }

// These tests go through Payload's REST router and GraphQL handler with a
// logged-in admin user, as the admin panel and API clients do. The Local API
// would not show the HTTP status, which is what an admin form acts on.
describe('automation-triggers and automation-steps through REST and GraphQL', () => {
  let dbFile: string
  let config: SanitizedConfig
  let payload: Payload
  let key: string
  let token: string

  beforeAll(async () => {
    dbFile = path.join(os.tmpdir(), `payload-automation-rest-${uniqueId()}.db`)
    key = uniqueId()
    config = await buildTestConfig({ dbFile })
    payload = await getPayload({ config, key })
    await payload.create({
      collection: 'users',
      data: { email: 'admin@example.com', password: 'admin-password' },
    })
    const login = await payload.login({
      collection: 'users',
      data: { email: 'admin@example.com', password: 'admin-password' },
    })
    token = login.token as string
  })

  afterAll(async () => {
    await payload.destroy()
    removeDbFile(dbFile)
  })

  const rest = async (
    method: 'GET' | 'PATCH' | 'POST',
    route: string,
    body?: Record<string, unknown>,
  ): Promise<{ json: any; status: number; text: string }> => {
    const response = await handleEndpoints({
      config,
      payloadInstanceCacheKey: key,
      request: new Request(`http://localhost/api${route}`, {
        body: body ? JSON.stringify(body) : undefined,
        headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' },
        method,
      }),
    })
    const text = await response.text()
    return { json: text ? JSON.parse(text) : undefined, status: response.status, text }
  }

  /** The field a refused request names, as the admin form reads it to mark the input. */
  const invalidField = (json: { errors?: RestError[] }): string | undefined => json.errors?.[0]?.data?.errors?.[0]?.path

  const messageFor = (json: { errors?: RestError[] }): string | undefined =>
    json.errors?.[0]?.data?.errors?.[0]?.message

  describe('a request that fails validation', () => {
    const cases: Array<{ body: Record<string, unknown>; field: string; label: string; message: RegExp; name: string }> = [
      {
        name: 'a webhook trigger without a secret',
        body: { name: 'QA', type: 'webhook', webhookPath: 'qa-hook' },
        field: 'webhookSecret',
        label: 'Webhook Secret',
        message: /secret is required/i,
      },
      {
        name: 'a webhook path with a slash',
        body: { name: 'QA', type: 'webhook', webhookPath: 'a/b', webhookSecret: 'x' },
        field: 'webhookPath',
        label: 'Webhook Path',
        message: /single path segment/,
      },
      {
        name: 'a webhook path with a space',
        body: { name: 'QA', type: 'webhook', webhookPath: 'a b', webhookSecret: 'x' },
        field: 'webhookPath',
        label: 'Webhook Path',
        message: /single path segment/,
      },
      {
        name: 'a webhook trigger without a path',
        body: { name: 'QA', type: 'webhook', webhookSecret: 'x' },
        field: 'webhookPath',
        label: 'Webhook Path',
        message: /path is required/i,
      },
      {
        name: 'a schedule that is not a cron expression',
        body: { name: 'QA', type: 'scheduled', schedule: 'not a cron' },
        field: 'schedule',
        label: 'Schedule',
        message: /Invalid cron expression "not a cron"/,
      },
      {
        name: 'a scheduled trigger without a schedule',
        body: { name: 'QA', type: 'scheduled' },
        field: 'schedule',
        label: 'Schedule',
        message: /Schedule is required/,
      },
      {
        name: 'an unknown time zone',
        body: { name: 'QA', type: 'scheduled', schedule: '0 3 * * *', timezone: 'Mars/Olympus' },
        field: 'timezone',
        label: 'Timezone',
        message: /Invalid timezone "Mars\/Olympus"/,
      },
      {
        name: 'a collection hook trigger without a collection',
        body: { name: 'QA', type: 'collection-hook', hook: 'afterChange' },
        field: 'collectionSlug',
        label: 'Collection Slug',
        message: /Collection is required/,
      },
      {
        name: 'a global hook trigger without a global',
        body: { name: 'QA', type: 'global-hook', hook: 'afterChange' },
        field: 'globalSlug',
        label: 'Global Slug',
        message: /Global is required/,
      },
      {
        name: 'a collection hook trigger without a hook',
        body: { name: 'QA', type: 'collection-hook', collectionSlug: 'posts' },
        field: 'hook',
        label: 'Hook',
        message: /Hook type is required/,
      },
    ]

    it.each(cases)('answers 400 and names the field for $name', async ({ body, field, label, message }) => {
      const before = await payload.count({ collection: 'automation-triggers' })

      const response = await rest('POST', '/automation-triggers', body)

      expect(response.status).toBe(400)
      expect(response.json.errors[0].name).toBe('ValidationError')
      expect(invalidField(response.json)).toBe(field)
      expect(messageFor(response.json)).toMatch(message)
      // What a toast in the admin panel shows: the field by its label, as
      // for Payload's own validation errors, not by its name in the data.
      expect(response.json.errors[0].message).toBe(`The following field is invalid: ${label}`)
      expect((await payload.count({ collection: 'automation-triggers' })).totalDocs).toBe(before.totalDocs)
    })

    it('answers 400 and names the field for a step without a type', async () => {
      const response = await rest('POST', '/automation-steps', { name: 'QA' })

      expect(response.status).toBe(400)
      expect(invalidField(response.json)).toBe('type')
      expect((await payload.count({ collection: 'automation-steps' })).totalDocs).toBe(0)
    })

    it('answers 400 on an update that would leave a stored trigger invalid', async () => {
      const trigger = await payload.create({
        collection: 'automation-triggers',
        data: { name: 'Nightly', type: 'scheduled', schedule: '0 3 * * *' },
      })

      const response = await rest('PATCH', `/automation-triggers/${trigger.id}`, { timezone: 'Mars/Olympus' })

      expect(response.status).toBe(400)
      expect(invalidField(response.json)).toBe('timezone')
    })

    it('still accepts a valid step and a valid scheduled trigger', async () => {
      const step = await rest('POST', '/automation-steps', { name: 'Valid', type: noopTask.slug })
      const trigger = await rest('POST', '/automation-triggers', {
        name: 'Valid',
        type: 'scheduled',
        schedule: '0 3 * * *',
        timezone: 'Europe/Amsterdam',
      })

      expect(step.status).toBe(201)
      expect(trigger.status).toBe(201)
    })
  })

  describe('the webhook secret', () => {
    const webhookSecretField = () => {
      const collection = payload.config.collections.find(({ slug }) => slug === 'automation-triggers')
      return collection?.fields.find((field) => 'name' in field && field.name === 'webhookSecret') as
        | { admin?: { readOnly?: boolean }; virtual?: unknown }
        | undefined
    }

    // Payload's config sanitizer sets `admin.readOnly = true` on every
    // virtual field whose config does not say `readOnly: false` (seen in
    // 3.94 and 3.96; the version this repository tests with predates it), and
    // the admin panel renders a read-only text field as a disabled input.
    // The assertion is on the exact value `false` because that is the only
    // value the sanitizer leaves alone.
    it('is an input the admin panel leaves enabled', () => {
      const field = webhookSecretField()

      expect(field?.virtual).toBe(true)
      expect(field?.admin?.readOnly).toBe(false)
    })

    const expectNoSecret = (serialized: string) => {
      for (const forbidden of [SECRET, ROTATED_SECRET, hashWebhookSecret(SECRET), hashWebhookSecret(ROTATED_SECRET)]) {
        expect(serialized).not.toContain(forbidden)
      }
    }

    const storedHash = async (id: number | string): Promise<unknown> =>
      (await payload.findByID({ collection: 'automation-triggers', id, showHiddenFields: true })).webhookSecretHash

    it('can be set and rotated through REST, and no REST response carries it or its hash', async () => {
      const created = await rest('POST', '/automation-triggers', {
        name: 'Orders',
        type: 'webhook',
        webhookPath: `orders-${uniqueId()}`,
        webhookSecret: SECRET,
      })
      expect(created.status).toBe(201)
      expectNoSecret(created.text)
      const id = created.json.doc.id as number | string
      expect(await storedHash(id)).toBe(hashWebhookSecret(SECRET))

      const read = await rest('GET', `/automation-triggers/${id}`)
      expect(read.status).toBe(200)
      expectNoSecret(read.text)
      expect(read.json.webhookSecret ?? null).toBeNull()
      expect(read.json).not.toHaveProperty('webhookSecretHash')

      const list = await rest('GET', '/automation-triggers?limit=100')
      expectNoSecret(list.text)

      // What the admin form sends when the secret input is left empty.
      const unchanged = await rest('PATCH', `/automation-triggers/${id}`, { name: 'Orders (renamed)', webhookSecret: '' })
      expect(unchanged.status).toBe(200)
      expectNoSecret(unchanged.text)
      expect(await storedHash(id)).toBe(hashWebhookSecret(SECRET))

      const rotated = await rest('PATCH', `/automation-triggers/${id}`, { webhookSecret: ROTATED_SECRET })
      expect(rotated.status).toBe(200)
      expectNoSecret(rotated.text)
      expect(await storedHash(id)).toBe(hashWebhookSecret(ROTATED_SECRET))

      // The hash can only come from a submitted secret, never from the client.
      const forged = await rest('PATCH', `/automation-triggers/${id}`, { webhookSecretHash: hashWebhookSecret('forged') })
      expect(forged.status).toBe(200)
      expect(await storedHash(id)).toBe(hashWebhookSecret(ROTATED_SECRET))
    })

    it('is not returned by GraphQL, and neither is its hash', async () => {
      const created = await payload.create({
        collection: 'automation-triggers',
        data: { name: 'GraphQL', type: 'webhook', webhookPath: `graphql-${uniqueId()}`, webhookSecret: SECRET },
      })
      const graphql = async (query: string): Promise<{ status: number; text: string }> => {
        const response = await GRAPHQL_POST(config)(
          new Request('http://localhost/api/graphql', {
            body: JSON.stringify({ query }),
            headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' },
            method: 'POST',
          }),
        )
        return { status: response.status, text: await response.text() }
      }
      const idLiteral = typeof created.id === 'number' ? String(created.id) : JSON.stringify(created.id)

      const withSecret = await graphql(`{ AutomationTrigger(id: ${idLiteral}) { id name webhookPath webhookSecret } }`)
      expect(JSON.parse(withSecret.text).data.AutomationTrigger.webhookSecret).toBeNull()
      expectNoSecret(withSecret.text)

      const withHash = await graphql(`{ AutomationTrigger(id: ${idLiteral}) { id webhookSecretHash } }`)
      expect(JSON.parse(withHash.text).data.AutomationTrigger.webhookSecretHash).toBeNull()
      expectNoSecret(withHash.text)
    })
  })
})
