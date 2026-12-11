import { describe, expect, it } from 'vitest'

import { isCredentialHeader, redactCredentials, REDACTED } from '../src/core/credential-redaction.js'

describe('redactCredentials', () => {
  it('replaces the credentials of an HTTP step input and keeps everything else', () => {
    const input = {
      authentication: { type: 'bearer', headerName: 'X-Api-Key', headerValue: 'key-1', password: 'pw-1', token: 'tok-1', username: 'me' },
      body: { note: 'plain', token: 'a body value is not a credential setting' },
      headers: { 'Authorization': 'Bearer abc', 'Content-Type': 'application/json', 'Cookie': 'sid=1', 'X-API-Key': 'k', 'X-Request-Id': '42' },
      url: 'https://user:s3cret@example.com/path?x=1',
    }
    expect(redactCredentials(input)).toEqual({
      authentication: { type: 'bearer', headerName: 'X-Api-Key', headerValue: REDACTED, password: REDACTED, token: REDACTED, username: 'me' },
      body: { note: 'plain', token: 'a body value is not a credential setting' },
      headers: { 'Authorization': REDACTED, 'Content-Type': 'application/json', 'Cookie': REDACTED, 'X-API-Key': REDACTED, 'X-Request-Id': '42' },
      url: `https://user:${REDACTED}@example.com/path?x=1`,
    })
    // The original is what the step's handler works with.
    expect(input.headers.Authorization).toBe('Bearer abc')
    expect(input.url).toContain('s3cret')
  })

  it('finds the same settings below the top level and in lists', () => {
    expect(redactCredentials({ requests: [{ headers: { authorization: 'Basic x' } }], nested: { Authorization: 'y' } }))
      .toEqual({ requests: [{ headers: { authorization: REDACTED } }], nested: { Authorization: REDACTED } })
  })

  it('returns the very same value when there is nothing to hide', () => {
    const input = { authentication: { type: 'none', token: '' }, headers: { Accept: 'text/plain' }, url: 'https://example.com/a@b' }
    expect(redactCredentials(input)).toBe(input)
  })

  it('copes with a value that contains itself', () => {
    const input: Record<string, unknown> = { headers: { Authorization: 'x' } }
    input.self = input
    const cleaned = redactCredentials(input)
    expect((cleaned.headers as Record<string, unknown>).Authorization).toBe(REDACTED)
    expect(cleaned.self).toBe(cleaned)
  })

  it.each(['Authorization', 'proxy-authorization', 'Cookie', 'Set-Cookie', 'X-API-Key', 'apikey', 'X-Auth-Token', 'X-Hub-Signature-256', 'X-Client-Secret'])(
    'treats the header %s as a credential',
    (name) => expect(isCredentialHeader(name)).toBe(true)
  )

  it.each(['Content-Type', 'Accept', 'User-Agent', 'X-Request-Id', 'Idempotency-Key'])(
    'does not treat the header %s as a credential',
    (name) => expect(isCredentialHeader(name)).toBe(false)
  )
})
