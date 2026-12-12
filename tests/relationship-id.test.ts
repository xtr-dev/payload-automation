import { describe, expect, it } from 'vitest'

import { evaluate, resolveStepInput, StepInputExpressionError } from '../src/core/expression-engine.js'
import { DocumentIdInputError, documentIdInput, resolveDocumentIdInput } from '../src/steps/document-id.js'

/** A stand-in for a `bson` ObjectId instance: a class instance with the marker and `toHexString`. */
class FakeObjectId {
  readonly _bsontype = 'ObjectId'
  constructor(private readonly hex: string) {}
  toHexString() {
    return this.hex
  }
}

const HEX = '65f1c0ffee0123456789abcd'

const idOf = (value: unknown) => evaluate('$id(trigger.doc.rel)', { steps: {}, trigger: { doc: { rel: value } } })

describe('$id', () => {
  it('returns a number or string ID as it is, without changing its type', async () => {
    await expect(idOf(7)).resolves.toBe(7)
    await expect(idOf(0)).resolves.toBe(0)
    await expect(idOf('7')).resolves.toBe('7')
    await expect(idOf(HEX)).resolves.toBe(HEX)
  })

  it('returns the id of a populated document', async () => {
    await expect(idOf({ id: 7, title: 'Session' })).resolves.toBe(7)
    await expect(idOf({ id: HEX, title: 'Session' })).resolves.toBe(HEX)
  })

  it('returns the id of a polymorphic value, populated or not', async () => {
    await expect(idOf({ relationTo: 'sessions', value: 7 })).resolves.toBe(7)
    await expect(idOf({ relationTo: 'sessions', value: HEX })).resolves.toBe(HEX)
    await expect(idOf({ relationTo: 'sessions', value: { id: 7, title: 'Session' } })).resolves.toBe(7)
  })

  it('reads a document that has fields called relationTo and value as a document', async () => {
    await expect(idOf({ id: 3, relationTo: 'sessions', value: 99 })).resolves.toBe(3)
  })

  it('returns an empty relationship as it is', async () => {
    await expect(idOf(null)).resolves.toBeNull()
    await expect(idOf(undefined)).resolves.toBeUndefined()
    await expect(idOf('')).resolves.toBe('')
    await expect(idOf({ relationTo: 'sessions', value: null })).resolves.toBeNull()
    await expect(evaluate('$id(trigger.doc.missing.deeper)', { steps: {}, trigger: { doc: {} } })).resolves.toBeUndefined()
  })

  it('maps over the list of a hasMany field, in every shape', async () => {
    await expect(idOf([1, 2, 3])).resolves.toEqual([1, 2, 3])
    await expect(idOf([{ id: 1 }, 2, { id: 'c' }])).resolves.toEqual([1, 2, 'c'])
    await expect(
      idOf([
        { relationTo: 'a', value: 1 },
        { relationTo: 'b', value: { id: 'x' } },
      ]),
    ).resolves.toEqual([1, 'x'])
    await expect(idOf([])).resolves.toEqual([])
    // A list of one stays a list.
    await expect(idOf([{ id: 1 }])).resolves.toEqual([1])
  })

  it('works per item in a path, for relationships inside array rows', async () => {
    const context = { steps: {}, trigger: { doc: { items: [{ product: 4 }, { product: { id: 5 } }] } } }
    await expect(evaluate('[trigger.doc.items.$id(product)]', context)).resolves.toEqual([4, 5])
    await expect(evaluate('$id(trigger.doc.items.product)', context)).resolves.toEqual([4, 5])
  })

  it('turns an ObjectId instance into its hex string', async () => {
    await expect(idOf(new FakeObjectId(HEX))).resolves.toBe(HEX)
    await expect(idOf({ id: new FakeObjectId(HEX) })).resolves.toBe(HEX)
    await expect(idOf({ relationTo: 'a', value: new FakeObjectId(HEX) })).resolves.toBe(HEX)
  })

  it('fails for a value that is neither an ID nor a document', async () => {
    await expect(idOf({ title: 'no id' })).rejects.toThrow('$id expects an ID, a document or a relationship value, and got an object without an "id"')
    await expect(idOf({ id: { nested: true } })).rejects.toThrow('an object whose "id" is not an ID')
    await expect(idOf(true)).rejects.toThrow('got a boolean')
    await expect(idOf([1, { title: 'no id' }])).rejects.toThrow('an object without an "id"')
  })

  it('names the step input when it fails inside one', async () => {
    const context = { steps: {}, trigger: { doc: { rel: { title: 'no id' } } } }
    const failure = await resolveStepInput({ id: '{{$id(trigger.doc.rel)}}' }, context).catch((error) => error)
    expect(failure).toBeInstanceOf(StepInputExpressionError)
    expect(failure.message).toBe(
      'The expression in input "id" could not be evaluated: $id expects an ID, a document or a relationship value, and got an object without an "id"',
    )
  })

  it('gives the same result as the type test it replaces', async () => {
    const long = '($type(trigger.doc.rel) = "object" ? trigger.doc.rel.id : trigger.doc.rel)'
    for (const rel of [7, '7', HEX, { id: 7 }, { id: HEX, title: 'x' }]) {
      const context = { steps: {}, trigger: { doc: { rel } } }
      expect(await evaluate('$id(trigger.doc.rel)', context)).toBe(await evaluate(long, context))
    }
  })

  it('does not take the name of a variable an expression binds itself', async () => {
    await expect(evaluate('($id := function($v) { "own" }; $id(1))', { steps: {}, trigger: {} })).resolves.toBe('own')
  })
})

describe('documentIdInput', () => {
  it('accepts an ID, a document and a polymorphic value, and keeps the type of the ID', () => {
    expect(documentIdInput(7)).toBe(7)
    expect(documentIdInput('7')).toBe('7')
    expect(documentIdInput({ id: 7, title: 'x' })).toBe(7)
    expect(documentIdInput({ relationTo: 'posts', value: { id: HEX } })).toBe(HEX)
    expect(documentIdInput(new FakeObjectId(HEX))).toBe(HEX)
  })

  it('reads an empty input as no ID', () => {
    expect(documentIdInput(undefined)).toBeUndefined()
    expect(documentIdInput(null)).toBeUndefined()
    expect(documentIdInput('')).toBeUndefined()
  })

  it('refuses anything else, naming the input', () => {
    expect(() => documentIdInput({ title: 'x' })).toThrow(DocumentIdInputError)
    expect(() => documentIdInput({ title: 'x' })).toThrow('Input "id" is not a document ID: got an object without an "id"')
    expect(() => documentIdInput([1, 2])).toThrow('Input "id" is not a document ID: got a list')
    expect(() => documentIdInput(false)).toThrow('got a boolean')
    expect(() => documentIdInput(Number.NaN)).toThrow('got the number NaN')
  })
})

describe('resolveDocumentIdInput', () => {
  it('reduces the id of a document step to the ID', () => {
    expect(resolveDocumentIdInput('read-document', { id: '{{trigger.doc.rel}}' }, { id: { id: 7, title: 'x' } })).toEqual({ id: 7 })
    expect(resolveDocumentIdInput('update-document', { id: '{{x}}' }, { data: {}, id: '7' })).toEqual({ data: {}, id: '7' })
  })

  it('refuses a configured id that came out empty, for each document step', () => {
    for (const stepType of ['read-document', 'update-document', 'delete-document']) {
      for (const input of [{}, { id: null }, { id: '' }]) {
        expect(() => resolveDocumentIdInput(stepType, { id: '{{trigger.doc.rel}}', where: {} }, input)).toThrow(
          'Input "id" is empty: its expression evaluated to no value, so there is no document to act on',
        )
      }
    }
  })

  it('leaves a step without a configured id alone', () => {
    const input = { where: { title: { equals: 'x' } } }
    expect(resolveDocumentIdInput('read-document', { where: input.where }, input)).toBe(input)
    expect(resolveDocumentIdInput('delete-document', { id: '', where: input.where }, input)).toBe(input)
    expect(resolveDocumentIdInput('read-document', { id: null }, input)).toBe(input)
  })

  it('leaves other step types alone', () => {
    const input = { id: { title: 'x' } }
    expect(resolveDocumentIdInput('http-request-step', { id: '{{x}}' }, input)).toBe(input)
    expect(resolveDocumentIdInput('create-document', { id: '{{x}}' }, {})).toEqual({})
  })
})
