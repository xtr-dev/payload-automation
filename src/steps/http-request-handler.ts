import type { TaskHandler } from 'payload'

import type { WorkflowsPluginConfig } from '../plugin/config-types.js'

import { createAddressPolicy } from '../utils/internal-address.js'
import { InternalAddressError, RequestNotPossibleError, sendHttpRequest } from './http-client.js'

interface HttpRequestInput {
  authentication?: {
    headerName?: string
    headerValue?: string
    password?: string
    token?: string
    type?: 'apikey' | 'basic' | 'bearer' | 'none'
    username?: string
  }
  body?: unknown
  failOnErrorStatus?: boolean
  headers?: Record<string, string>
  method?: string
  retries?: number
  retryDelay?: number
  timeout?: number
  url: string
}

/**
 * Response statuses worth sending the request again for: the server (or a
 * proxy in front of it) could not answer right now. Any other 4xx says the
 * request itself is wrong, and repeating it would get the same answer.
 */
const TRANSIENT_STATUSES = new Set([408, 429])
const isTransientStatus = (status: number): boolean => status >= 500 || TRANSIENT_STATUSES.has(status)

/**
 * A failed step. Payload records `errorMessage` for a failed task and
 * discards its output, so the message is what a workflow run shows as the
 * step's error. It holds the reason only, never the request's headers.
 */
const failed = (errorMessage: string, statusText: string, duration: number, status = 0) => ({
  errorMessage,
  output: { body: '', data: null, duration, error: errorMessage, headers: {}, status, statusText },
  state: 'failed' as const,
})

const describeNetworkError = (error: unknown, timeout: number): string => {
  if (!(error instanceof Error)) {
    return 'Unknown error'
  }
  if (error.name === 'AbortError') {
    return `Request timeout after ${timeout}ms`
  }
  if (error instanceof InternalAddressError || error instanceof RequestNotPossibleError) {
    return error.message
  }
  // `node:http` reports some failures (several addresses refused, say) as
  // an AggregateError whose own message is empty.
  const first = (error as { errors?: unknown[] }).errors?.[0]
  const message = error.message || (first instanceof Error ? first.message : '') || error.name
  return `Network error: ${message}`
}

/**
 * The HTTP request step: sends one request and returns the response.
 *
 * The step fails when the request cannot be made (invalid URL, an address
 * the host does not allow, network error, timeout) and, unless the input
 * sets `failOnErrorStatus: false`, when the response status is 4xx or 5xx.
 * A failed step is what the workflow's error handling and the step's retry
 * policy act on, so by default an endpoint that answers with an error stops
 * the workflow like any other failing step.
 *
 * `retries` sends the request again inside this one attempt of the step:
 * after a network error or timeout, and after a response whose status says
 * the server could not answer right now (408, 429, 5xx) when such a status
 * fails the step. The step's own retry policy on the workflow comes on top:
 * each of its attempts runs this handler, with its `retries`, again.
 */
export const httpStepHandler: TaskHandler<'http-request-step'> = async ({ input, req }) => {
  const startTime = Date.now()
  const logger = req?.payload?.logger

  try {
    if (!input || !input.url) {
      return failed('URL is required for HTTP request', 'Invalid Input', 0)
    }
    const typedInput = input as HttpRequestInput

    try {
      new URL(typedInput.url)
    } catch {
      return failed(`Invalid URL: ${typedInput.url}`, 'Invalid URL', 0)
    }

    // Read without getPluginConfig, which throws when the options are
    // missing: the handler also runs as a plain Payload task of a host that
    // registered it without the plugin, and then nothing internal is allowed.
    const pluginOptions = req?.payload?.config?.custom?.pluginConfigs?.['@xtr-dev/payload-automation'] as
      | undefined
      | WorkflowsPluginConfig
    const policy = createAddressPolicy(pluginOptions?.httpStep?.allowInternalAddresses)

    const method = (typedInput.method || 'GET').toUpperCase()
    const timeout = typedInput.timeout || 30000
    const failOnErrorStatus = typedInput.failOnErrorStatus !== false
    const headers: Record<string, string> = {
      'User-Agent': 'PayloadCMS-Automation/1.0',
      ...typedInput.headers,
    }

    const authentication = typedInput.authentication
    switch (authentication?.type) {
      case 'apikey':
        if (authentication.headerName && authentication.headerValue) {
          headers[authentication.headerName] = authentication.headerValue
        }
        break
      case 'basic':
        if (authentication.username && authentication.password) {
          headers['Authorization'] = `Basic ${btoa(`${authentication.username}:${authentication.password}`)}`
        }
        break
      case 'bearer':
        if (authentication.token) {
          headers['Authorization'] = `Bearer ${authentication.token}`
        }
        break
      default:
        break
    }

    let requestBody: string | undefined
    if (['PATCH', 'POST', 'PUT'].includes(method) && typedInput.body) {
      if (typeof typedInput.body === 'string') {
        requestBody = typedInput.body
      } else {
        requestBody = JSON.stringify(typedInput.body)
        if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
          headers['Content-Type'] = 'application/json'
        }
      }
    }

    const maxRetries = Math.min(Math.max(typedInput.retries || 0, 0), 5)
    const retryDelay = Math.max(typedInput.retryDelay || 1000, 100)
    let lastFailure = failed('HTTP request failed', 'Request Failed', 0)

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        logger?.info({ attempt: attempt + 1, delay: retryDelay, maxRetries: maxRetries + 1 }, 'HTTP request retry attempt')
        await new Promise((resolve) => setTimeout(resolve, retryDelay))
      }

      // The timeout covers one request, redirects and response body
      // included, so a retry gets the full time again.
      const abortController = new AbortController()
      const timeoutId = setTimeout(() => abortController.abort(), timeout)
      try {
        const response = await sendHttpRequest({
          body: requestBody,
          credentialHeaders: authentication?.type === 'apikey' && authentication.headerName ? [authentication.headerName] : [],
          headers,
          method,
          policy,
          signal: abortController.signal,
          url: typedInput.url,
        })
        const duration = Date.now() - startTime

        let parsedData: unknown = null
        const contentType = response.headers['content-type'] || ''
        if (contentType.includes('application/json') || contentType.includes('text/json')) {
          try {
            parsedData = JSON.parse(response.body)
          } catch {
            // A body that is not the JSON its header announces stays text.
          }
        }

        logger?.info({ attempt: attempt + 1, duration, method, status: response.status }, 'HTTP request completed')

        if (failOnErrorStatus && response.status >= 400) {
          lastFailure = failed(
            `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`,
            response.statusText,
            duration,
            response.status
          )
          if (isTransientStatus(response.status)) {
            continue
          }
          return lastFailure
        }

        return {
          output: {
            body: response.body,
            data: parsedData,
            duration,
            headers: response.headers,
            status: response.status,
            statusText: response.statusText,
          },
          state: 'succeeded',
        }
      } catch (error) {
        const message = describeNetworkError(error, timeout)
        lastFailure = failed(message, 'Request Failed', Date.now() - startTime)
        logger?.warn(
          { attempt: attempt + 1, error: message, maxRetries: maxRetries + 1, method },
          'HTTP request attempt failed'
        )
        // Sending these again would end the same way.
        if (error instanceof InternalAddressError || error instanceof RequestNotPossibleError) {
          return lastFailure
        }
      } finally {
        clearTimeout(timeoutId)
      }
    }

    logger?.error(
      { error: lastFailure.errorMessage, method, totalAttempts: maxRetries + 1 },
      'HTTP request failed after all retries'
    )
    return lastFailure
  } catch (unexpectedError) {
    const message = unexpectedError instanceof Error ? unexpectedError.message : 'Unexpected error'
    logger?.error({ error: message }, 'Unexpected error in HTTP request handler')
    return failed(`HTTP request handler error: ${message}`, 'Handler Error', Date.now() - startTime)
  }
}
