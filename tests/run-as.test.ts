import type { PayloadRequest } from 'payload'

import { describe, expect, it } from 'vitest'

import {
  bindStepRunAs,
  describeRunAs,
  getRunAs,
  isolateRequest,
  normalizeRunAsMode,
  toRunAsUserRef,
  toStoredRunUser,
} from '../src/core/run-as.js'

describe('normalizeRunAsMode', () => {
  it('reads a missing or unknown value as system', () => {
    expect(normalizeRunAsMode('author')).toBe('author')
    expect(normalizeRunAsMode('trigger-user')).toBe('trigger-user')
    for (const value of ['system', undefined, null, '', 'root']) {
      expect(normalizeRunAsMode(value)).toBe('system')
    }
  })
})

describe('toRunAsUserRef', () => {
  it('reads an id, a populated user and the text pair stored on a run', () => {
    expect(toRunAsUserRef({ relationTo: 'users', value: 7 })).toEqual({ relationTo: 'users', value: 7 })
    expect(toRunAsUserRef({ relationTo: 'members', value: { id: 'abc', email: 'a@b.c' } })).toEqual({ relationTo: 'members', value: 'abc' })
    expect(toRunAsUserRef(toStoredRunUser({ relationTo: 'users', value: 7 }))).toEqual({ relationTo: 'users', value: '7' })
  })

  it('returns nothing for an empty reference', () => {
    for (const value of [undefined, null, 7, {}, { relationTo: 'users' }, { relationTo: 'users', value: null }, toStoredRunUser(undefined)]) {
      expect(toRunAsUserRef(value)).toBeUndefined()
    }
  })
})

describe('describeRunAs', () => {
  it('names the mode and the user', () => {
    expect(describeRunAs({ mode: 'system' })).toBe('system')
    expect(describeRunAs({ mode: 'author', ref: { relationTo: 'users', value: 3 } })).toBe('its author (users:3)')
    expect(describeRunAs({ mode: 'trigger-user', ref: { relationTo: 'members', value: 'x' } })).toBe('the user who triggered it (members:x)')
    expect(describeRunAs({ mode: 'trigger-user' })).toContain('public access')
  })
})

describe('isolateRequest', () => {
  it('keeps its own keys to itself and shares the rest with the request', () => {
    const original = { context: { a: 1 }, transactionID: 't1', user: { id: 1 } } as unknown as PayloadRequest
    const view = isolateRequest(original, { payloadDataLoader: undefined, user: null })

    expect(view.user).toBeNull()
    expect('payloadDataLoader' in view).toBe(true)
    expect(view.transactionID).toBe('t1')

    // What the Local API writes to a request it is given.
    view.user = { id: 2 } as never
    view.payloadDataLoader = { marker: true } as never
    view.transactionID = 't2'

    expect(original.user).toEqual({ id: 1 })
    expect(original.payloadDataLoader).toBeUndefined()
    expect(view.user).toEqual({ id: 2 })
    // Not isolated, so the view and the request stay in one transaction.
    expect(original.transactionID).toBe('t2')
  })

  it('works on a Request object, whose methods and getters need the object itself', async () => {
    const original = Object.assign(
      new Request('http://localhost/api/x', { body: '{"a":1}', headers: { 'x-test': 'yes' }, method: 'POST' }),
      { user: { id: 1 } }
    ) as unknown as PayloadRequest
    const view = isolateRequest(original, { user: null })

    expect(view.user).toBeNull()
    expect(view.headers.get('x-test')).toBe('yes')
    expect(view.url).toBe('http://localhost/api/x')
    expect(await view.json!()).toEqual({ a: 1 })
  })
})

describe('getRunAs', () => {
  it('describes a request outside a workflow, and a system run, as full access with the request as it is', () => {
    const req = { user: { id: 1 } } as unknown as PayloadRequest

    expect(bindStepRunAs(req, { mode: 'system', user: null })).toBe(req)
    expect(bindStepRunAs(req, undefined)).toBe(req)
    expect(getRunAs(req)).toEqual({ access: { overrideAccess: true, req, user: { id: 1 } }, mode: 'system', user: null })
  })

  it('gives a step that runs as a user a request that carries that user, and nobody for an anonymous run', () => {
    const req = { query: { depth: 2 }, user: { id: 1 } } as unknown as PayloadRequest
    const author = { collection: 'users', id: 9 } as never

    const stepReq = bindStepRunAs(req, { mode: 'author', user: author })
    expect(stepReq).not.toBe(req)
    expect(stepReq.user).toBe(author)
    expect(getRunAs(stepReq)).toEqual({ access: { overrideAccess: false, req: stepReq, user: author }, mode: 'author', user: author })
    // The Local API sets the depth on the request's query; not on the original.
    stepReq.query.depth = 0
    expect(req.query.depth).toBe(2)

    const anonymous = bindStepRunAs(req, { mode: 'trigger-user', user: null })
    expect(anonymous.user).toBeNull()
    expect(getRunAs(anonymous).access).toEqual({ overrideAccess: false, req: anonymous, user: null })
    expect(req.user).toEqual({ id: 1 })
  })
})
