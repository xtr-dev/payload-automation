import { describe, expect, it } from 'vitest'

import { canDuplicateWorkflow } from '../src/utils/can-duplicate.js'
import { fieldErrorLabel } from '../src/utils/field-label.js'

const collection = {
  flattenedFields: [
    { name: 'runAs', label: 'Run As' },
    { name: 'translated', label: { en: 'Translated', nl: 'Vertaald' } },
    { name: 'unlabelled', label: false },
    {
      name: 'steps',
      flattenedFields: [{ name: 'slug', label: 'Slug' }],
      label: 'Steps',
    },
  ],
} as never

describe('fieldErrorLabel', () => {
  it('returns the label of a top-level field', () => {
    expect(fieldErrorLabel(collection, 'runAs')).toBe('Run As')
  })

  it('labels a field in an array row as Payload does, with the row counted from 1', () => {
    expect(fieldErrorLabel(collection, 'steps.1.slug')).toBe('Steps 2 > Slug')
  })

  it('hands a label per language through as it is', () => {
    expect(fieldErrorLabel(collection, 'translated')).toEqual({ en: 'Translated', nl: 'Vertaald' })
  })

  it('returns nothing, leaving Payload its fallback to the path, for a field it cannot label', () => {
    expect(fieldErrorLabel(collection, 'unknown')).toBeUndefined()
    expect(fieldErrorLabel(collection, 'unlabelled')).toBeUndefined()
    expect(fieldErrorLabel(collection, 'steps.0.unknown')).toBeUndefined()
    expect(fieldErrorLabel(undefined, 'runAs')).toBeUndefined()
  })
})

describe('canDuplicateWorkflow', () => {
  const all = { 'automation-steps': { create: true }, 'automation-triggers': { create: true }, workflows: { create: true } }

  it('is true for a user who may create workflows, steps and triggers', () => {
    expect(canDuplicateWorkflow({ collections: all })).toBe(true)
  })

  it('reads the permission shape of earlier Payload 3 versions', () => {
    const older = Object.fromEntries(Object.keys(all).map((slug) => [slug, { create: { permission: true } }]))
    expect(canDuplicateWorkflow({ collections: older })).toBe(true)
  })

  it.each(['workflows', 'automation-steps', 'automation-triggers'])('is false without create on %s', (slug) => {
    expect(canDuplicateWorkflow({ collections: { ...all, [slug]: { read: true } } })).toBe(false)
    expect(canDuplicateWorkflow({ collections: { ...all, [slug]: { create: { permission: false } } } })).toBe(false)
  })

  it('is false while the permissions are not loaded', () => {
    expect(canDuplicateWorkflow(undefined)).toBe(false)
    expect(canDuplicateWorkflow(null)).toBe(false)
  })
})
