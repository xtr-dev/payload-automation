import type { AddressInfo } from 'net'

import http from 'http'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { httpStepHandler } from '../src/steps/http-request-handler.js'

type Received = { authorization?: string; body: string; headers: http.IncomingHttpHeaders; method?: string; url?: string }
type Reply = (received: Received, res: http.ServerResponse, count: number) => void

const servers: http.Server[] = []

/** Starts a server on 127.0.0.1 that records every request and answers with `reply`. */
const startServer = async (reply: Reply): Promise<{ port: number; received: Received[] }> => {
  const received: Received[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const request = {
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
        headers: req.headers,
        method: req.method,
        url: req.url,
      }
      received.push(request)
      reply(request, res, received.length)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: (server.address() as AddressInfo).port, received }
}

/** Handler arguments as Payload passes them, with the plugin option that decides which internal addresses are allowed. */
function makeArgs(input: unknown, allowInternalAddresses?: boolean | string[]) {
  return {
    input,
    job: {},
    req: {
      payload: {
        config: { custom: { pluginConfigs: { '@xtr-dev/payload-automation': { httpStep: { allowInternalAddresses } } } } },
        logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
      },
    },
  } as unknown as Parameters<typeof httpStepHandler>[0]
}

const errorOf = (result: unknown): string | undefined => (result as { errorMessage?: string }).errorMessage

describe('httpStepHandler', () => {
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
  })

  it('fails with the reason when the url is missing', async () => {
    const result = await httpStepHandler(makeArgs({}))
    expect(result.state).toBe('failed')
    expect(errorOf(result)).toBe('URL is required for HTTP request')
  })

  it('fails with the reason when the url is malformed', async () => {
    const result = await httpStepHandler(makeArgs({ url: 'not-a-url' }))
    expect(result.state).toBe('failed')
    expect(errorOf(result)).toBe('Invalid URL: not-a-url')
  })

  it('refuses a URL that is not http or https', async () => {
    const result = await httpStepHandler(makeArgs({ url: 'file:///etc/passwd' }, true))
    expect(result.state).toBe('failed')
    expect(errorOf(result)).toContain('Unsupported URL scheme')
  })

  it('succeeds and parses a JSON response body', async () => {
    const { port, received } = await startServer((_request, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true }))
    })

    const result = await httpStepHandler(
      makeArgs({ body: { a: 1 }, method: 'POST', url: `http://127.0.0.1:${port}/api?x=1` }, ['127.0.0.1'])
    )

    expect(result.state).toBe('succeeded')
    expect(result.output.status).toBe(200)
    expect(result.output.data).toEqual({ ok: true })
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({ body: '{"a":1}', method: 'POST', url: '/api?x=1' })
    expect(received[0].headers['content-type']).toBe('application/json')
  })

  it('reads a compressed response', async () => {
    const zlib = await import('zlib')
    const { port } = await startServer((_request, res) => {
      res.setHeader('content-encoding', 'gzip')
      res.end(zlib.gzipSync('compressed text'))
    })

    const result = await httpStepHandler(makeArgs({ url: `http://127.0.0.1:${port}/` }, true))

    expect(result.output.body).toBe('compressed text')
  })

  describe('response status', () => {
    it.each([400, 404, 500, 503])('fails the step on a %i response, with the status as the reason', async (status) => {
      const { port, received } = await startServer((_request, res) => {
        res.statusCode = status
        res.end('nope')
      })

      const result = await httpStepHandler(makeArgs({ url: `http://127.0.0.1:${port}/` }, true))

      expect(result.state).toBe('failed')
      expect(errorOf(result)).toBe(`HTTP ${status} ${http.STATUS_CODES[status]}`)
      expect(received).toHaveLength(1)
    })

    it('lets the step succeed on an error status with failOnErrorStatus: false', async () => {
      const { port } = await startServer((_request, res) => {
        res.statusCode = 500
        res.end('nope')
      })

      const result = await httpStepHandler(makeArgs({ failOnErrorStatus: false, url: `http://127.0.0.1:${port}/` }, true))

      expect(result.state).toBe('succeeded')
      expect(result.output.status).toBe(500)
      expect(result.output.body).toBe('nope')
    })

    it('sends the request again after a 503 when the step has retries, and succeeds when the server recovers', async () => {
      const { port, received } = await startServer((_request, res, count) => {
        res.statusCode = count === 1 ? 503 : 200
        res.end('answer')
      })

      const result = await httpStepHandler(
        makeArgs({ retries: 2, retryDelay: 100, url: `http://127.0.0.1:${port}/` }, true)
      )

      expect(result.state).toBe('succeeded')
      expect(received).toHaveLength(2)
    })

    it('does not send the request again after a 404, whatever the retries', async () => {
      const { port, received } = await startServer((_request, res) => {
        res.statusCode = 404
        res.end()
      })

      const result = await httpStepHandler(
        makeArgs({ retries: 3, retryDelay: 100, url: `http://127.0.0.1:${port}/` }, true)
      )

      expect(result.state).toBe('failed')
      expect(received).toHaveLength(1)
    })

    it('does not send the request again after a 503 that does not fail the step', async () => {
      const { port, received } = await startServer((_request, res) => {
        res.statusCode = 503
        res.end()
      })

      const result = await httpStepHandler(
        makeArgs({ failOnErrorStatus: false, retries: 3, retryDelay: 100, url: `http://127.0.0.1:${port}/` }, true)
      )

      expect(result.state).toBe('succeeded')
      expect(received).toHaveLength(1)
    })
  })

  describe('network errors', () => {
    it('fails after exhausting retries, with the reason', async () => {
      // A port nothing listens on: the server is closed again before the request.
      const { port } = await startServer(() => undefined)
      await new Promise((resolve) => servers.pop()!.close(resolve))

      const result = await httpStepHandler(
        makeArgs({ retries: 1, retryDelay: 100, url: `http://127.0.0.1:${port}/` }, true)
      )

      expect(result.state).toBe('failed')
      expect(errorOf(result)).toMatch(/^Network error: .*ECONNREFUSED/)
    })

    it('fails with a timeout when the server does not answer in time', async () => {
      const { port } = await startServer(() => undefined)

      const result = await httpStepHandler(makeArgs({ timeout: 200, url: `http://127.0.0.1:${port}/` }, true))

      expect(result.state).toBe('failed')
      expect(errorOf(result)).toBe('Request timeout after 200ms')
    })
  })

  describe('internal addresses', () => {
    it.each([
      ['the loopback address', 'http://127.0.0.1:PORT/'],
      ['another spelling of the loopback address', 'http://2130706433:PORT/'],
      ['the IPv6 spelling of the loopback address', 'http://[::ffff:127.0.0.1]:PORT/'],
      ['a host name that resolves to the loopback address', 'http://localhost:PORT/'],
    ])('refuses %s by default and sends nothing', async (_label, url) => {
      const { port, received } = await startServer((_request, res) => res.end('internal'))

      const result = await httpStepHandler(makeArgs({ retries: 2, retryDelay: 100, url: url.replace('PORT', String(port)) }))

      expect(result.state).toBe('failed')
      expect(errorOf(result)).toMatch(/^Request refused: .*loopback address.*httpStep\.allowInternalAddresses/)
      expect(received).toHaveLength(0)
    })

    it.each([
      ['the cloud metadata address', 'http://169.254.169.254/latest/meta-data/'],
      ['a private address', 'http://10.0.0.1/'],
      ['the unspecified address', 'http://0.0.0.0/'],
      ['the IPv6 loopback address', 'http://[::1]/'],
      ['an IPv6 unique local address', 'http://[fd00::1]/'],
    ])('refuses %s by default', async (_label, url) => {
      const result = await httpStepHandler(makeArgs({ timeout: 500, url }))

      expect(result.state).toBe('failed')
      expect(errorOf(result)).toMatch(/^Request refused: /)
    })

    it('refuses a redirect to an internal address although the first address is allowed', async () => {
      const target = await startServer((_request, res) => res.end('internal'))
      // The entry server is reached through the allowed host name; the
      // redirect names the address, which is not on the list.
      const entry = await startServer((_request, res) => {
        res.statusCode = 302
        res.setHeader('location', `http://127.0.0.1:${target.port}/secret`)
        res.end()
      })

      const result = await httpStepHandler(makeArgs({ url: `http://localhost:${entry.port}/` }, ['localhost']))

      expect(result.state).toBe('failed')
      expect(errorOf(result)).toMatch(/^Request refused: "127\.0\.0\.1", a loopback address/)
      expect(entry.received).toHaveLength(1)
      expect(target.received).toHaveLength(0)
    })

    it('allows a listed address, a listed range and a listed host name', async () => {
      const { port, received } = await startServer((_request, res) => res.end('ok'))

      for (const [url, allowed] of [
        [`http://127.0.0.1:${port}/`, ['127.0.0.1']],
        [`http://127.0.0.1:${port}/`, ['127.0.0.0/8']],
        [`http://localhost:${port}/`, ['localhost']],
        [`http://localhost:${port}/`, ['127.0.0.0/8', '::1']],
      ] as Array<[string, string[]]>) {
        const result = await httpStepHandler(makeArgs({ url }, allowed))
        expect(result.state).toBe('succeeded')
      }
      expect(received).toHaveLength(4)
    })
  })

  describe('redirects', () => {
    it('follows a redirect and keeps the credentials on the same origin', async () => {
      const { port, received } = await startServer((request, res) => {
        if (request.url === '/start') {
          res.statusCode = 307
          res.setHeader('location', '/end')
          res.end()
        } else {
          res.end('arrived')
        }
      })

      const result = await httpStepHandler(
        makeArgs(
          { authentication: { type: 'bearer', token: 'tok' }, body: 'payload', method: 'POST', url: `http://127.0.0.1:${port}/start` },
          true
        )
      )

      expect(result.output.body).toBe('arrived')
      expect(received.map((request) => [request.method, request.url, request.authorization, request.body])).toEqual([
        ['POST', '/start', 'Bearer tok', 'payload'],
        ['POST', '/end', 'Bearer tok', 'payload'],
      ])
    })

    it('does not send credentials on to another origin, and continues a POST as GET after a 302', async () => {
      const other = await startServer((_request, res) => res.end('other origin'))
      const entry = await startServer((_request, res) => {
        res.statusCode = 302
        res.setHeader('location', `http://127.0.0.1:${other.port}/landing`)
        res.end()
      })

      const result = await httpStepHandler(
        makeArgs(
          {
            authentication: { type: 'apikey', headerName: 'X-Tenant', headerValue: 'key-1' },
            body: { a: 1 },
            headers: { 'Authorization': 'Bearer tok', 'X-Trace': 'kept' },
            method: 'POST',
            url: `http://127.0.0.1:${entry.port}/`,
          },
          true
        )
      )

      expect(result.output.body).toBe('other origin')
      expect(entry.received[0].headers['x-tenant']).toBe('key-1')
      expect(other.received).toHaveLength(1)
      expect(other.received[0]).toMatchObject({ body: '', method: 'GET', url: '/landing' })
      expect(other.received[0].headers.authorization).toBeUndefined()
      expect(other.received[0].headers['x-tenant']).toBeUndefined()
      expect(other.received[0].headers['x-trace']).toBe('kept')
    })

    it('gives up on a redirect loop', async () => {
      const { port } = await startServer((_request, res) => {
        res.statusCode = 302
        res.setHeader('location', '/again')
        res.end()
      })

      const result = await httpStepHandler(makeArgs({ url: `http://127.0.0.1:${port}/` }, true))

      expect(result.state).toBe('failed')
      expect(errorOf(result)).toContain('Too many redirects')
    })
  })
})
