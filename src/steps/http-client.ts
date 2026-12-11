import type { LookupFunction } from 'node:net'

import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import zlib from 'node:zlib'

import { isCredentialHeader } from '../core/credential-redaction.js'
import { type AddressPolicy, bareAddress } from '../utils/internal-address.js'

/**
 * The HTTP client of the HTTP request step: one request, with redirects
 * followed here instead of by the runtime, and with every connection checked
 * against the address policy (see internal-address.ts).
 *
 * It uses `node:http` rather than `fetch` because of where the check has to
 * happen. A host name can resolve to a public address when it is checked and
 * to an internal one when the connection is made a moment later (DNS
 * rebinding). `node:http` accepts the function that resolves the name for
 * the connection, so the check runs on the very answer the socket connects
 * to and there is nothing in between; `fetch` resolves on its own and offers
 * no such hook. Redirects are followed one request at a time for the same
 * reason: each target is a new connection and is checked like the first.
 */

/** A request that was refused because it would connect to an internal address. */
export class InternalAddressError extends Error {
  constructor(hostName: string, address: string, kind: string) {
    const target = hostName === address ? `"${address}"` : `"${hostName}" resolves to ${address}`
    super(
      `Request refused: ${target}, a ${kind} address. Internal addresses are blocked unless ` +
      `the plugin option httpStep.allowInternalAddresses allows them`
    )
    this.name = 'InternalAddressError'
  }
}

/** A request that cannot be made as configured; repeating it would fail the same way. */
export class RequestNotPossibleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RequestNotPossibleError'
  }
}

export interface HttpClientResponse {
  body: string
  /** Header names in lower case; a header sent several times is joined with `, `. */
  headers: Record<string, string>
  status: number
  statusText: string
}

export interface HttpClientRequest {
  body?: string
  /**
   * Names of headers that carry a credential although their name does not
   * say so (the header an API key is configured to be sent in). They are
   * left out, like the well-known ones, when a redirect leaves the origin.
   */
  credentialHeaders?: string[]
  headers: Record<string, string>
  method: string
  policy: AddressPolicy
  signal?: AbortSignal
  url: string
}

/** As many redirects as `fetch` follows before it gives up. */
const MAX_REDIRECTS = 20

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * The function `node:http` resolves a host name with, wrapped so that every
 * address in the answer is checked before the socket may use it. One
 * internal address among several refuses the request: which of them the
 * socket picks is not ours to decide.
 */
const guardedLookup = (policy: AddressPolicy): LookupFunction => (hostName, options, callback) => {
  dns.lookup(hostName, options, (error, address, family) => {
    if (error) {
      callback(error, address as string, family)
      return
    }
    const answers = Array.isArray(address) ? address : [{ address, family }]
    for (const answer of answers) {
      const kind = policy.refusal(answer.address)
      if (kind !== undefined) {
        callback(new InternalAddressError(hostName, answer.address, kind), address as string, family)
        return
      }
    }
    callback(null, address as string, family)
  })
}

const decode = (body: Buffer, encoding: string | undefined): Buffer => {
  switch (encoding?.trim().toLowerCase()) {
    case 'br':
      return zlib.brotliDecompressSync(body)
    case 'deflate':
      return zlib.inflateSync(body)
    case 'gzip':
    case 'x-gzip':
      return zlib.gunzipSync(body)
    default:
      return body
  }
}

/** Sends one request, without following a redirect. */
const sendOnce = (
  url: URL,
  request: Omit<HttpClientRequest, 'url'>
): Promise<{ location?: string } & HttpClientResponse> =>
  new Promise((resolve, reject) => {
    const hostName = bareAddress(url.hostname)
    let lookup: LookupFunction | undefined
    if (isIP(hostName) !== 0) {
      // No name is resolved for an address written in the URL, so it is
      // checked here. The URL parser has already turned other spellings of
      // an IPv4 address (`0x7f.1`, `2130706433`) into the dotted form.
      const kind = request.policy.refusal(hostName)
      if (kind !== undefined) {
        reject(new InternalAddressError(hostName, hostName, kind))
        return
      }
    } else if (!request.policy.allowsHostName(hostName)) {
      lookup = guardedLookup(request.policy)
    }

    const transport = url.protocol === 'https:' ? https : http
    const outgoing = transport.request(
      url,
      {
        // A connection of its own for every request. A pooled connection may
        // have been opened by other code in the process, to an address that
        // nobody checked.
        agent: false,
        headers: {
          'Accept': '*/*',
          'Accept-Encoding': 'gzip, deflate, br',
          ...request.headers,
          ...(request.body !== undefined ? { 'Content-Length': String(Buffer.byteLength(request.body)) } : {}),
        },
        lookup,
        method: request.method,
        signal: request.signal,
      },
      (incoming) => {
        const chunks: Buffer[] = []
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
        incoming.on('error', reject)
        // A connection that ends before the whole body arrived (the timeout
        // fired, the server went away) closes without an `end` event.
        incoming.on('close', () => {
          if (!incoming.complete) {
            reject(request.signal?.aborted
              ? Object.assign(new Error('The request was aborted'), { name: 'AbortError' })
              : new Error('The connection closed before the response was complete'))
          }
        })
        incoming.on('end', () => {
          const headers: Record<string, string> = {}
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (value !== undefined) {
              headers[name] = Array.isArray(value) ? value.join(', ') : value
            }
          }
          try {
            resolve({
              body: decode(Buffer.concat(chunks), headers['content-encoding']).toString('utf8'),
              headers,
              location: headers.location,
              status: incoming.statusCode ?? 0,
              statusText: incoming.statusMessage ?? '',
            })
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        })
      }
    )
    outgoing.on('error', reject)
    outgoing.end(request.body)
  })

/**
 * Sends `request` and follows redirects. Rejects with:
 * - `InternalAddressError` when the URL, or any redirect on the way, leads
 *   to an address the policy refuses;
 * - `RequestNotPossibleError` for a URL that is not http(s) and for more
 *   than 20 redirects;
 * - the error of `node:http` for anything the network does (its `name` is
 *   `AbortError` when `signal` fired).
 *
 * A redirect is followed the way `fetch` does: 303, and 301 or 302 after a
 * POST, continue as a GET without the body; 307 and 308 repeat the request.
 * A redirect to another origin (scheme, host or port) continues without the
 * headers that carry credentials, so a secret meant for one server is never
 * sent to the server it points at.
 */
export const sendHttpRequest = async (request: HttpClientRequest): Promise<HttpClientResponse> => {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    throw new RequestNotPossibleError(`Invalid URL: ${request.url}`)
  }
  let { body, method } = request
  let headers = { ...request.headers }
  const credentialHeaders = new Set((request.credentialHeaders ?? []).map((name) => name.toLowerCase()))

  for (let redirects = 0; ; redirects++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new RequestNotPossibleError(`Unsupported URL scheme "${url.protocol}" (only http and https)`)
    }
    const response = await sendOnce(url, { body, headers, method, policy: request.policy, signal: request.signal })
    if (!REDIRECT_STATUSES.has(response.status) || response.location === undefined) {
      const { location: _location, ...result } = response
      return result
    }
    if (redirects >= MAX_REDIRECTS) {
      throw new RequestNotPossibleError(`Too many redirects (more than ${MAX_REDIRECTS})`)
    }
    let next: URL
    try {
      next = new URL(response.location, url)
    } catch {
      throw new RequestNotPossibleError(`Redirect to an invalid URL: ${response.location}`)
    }
    const becomesGet = response.status === 303
      ? method !== 'GET' && method !== 'HEAD'
      : (response.status === 301 || response.status === 302) && method === 'POST'
    if (becomesGet) {
      method = 'GET'
      body = undefined
      headers = Object.fromEntries(
        Object.entries(headers).filter(([name]) => !/^content-(?:type|length|encoding|language|location)$/i.test(name))
      )
    }
    if (next.origin !== url.origin) {
      headers = Object.fromEntries(
        Object.entries(headers).filter(([name]) => !isCredentialHeader(name) && !credentialHeaders.has(name.toLowerCase()))
      )
    }
    url = next
  }
}
