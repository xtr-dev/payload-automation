import { afterEach, describe, expect, it, vi } from 'vitest'

import { copyToken } from './duplicate-workflow.js'

describe('copyToken', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns six characters of a-z and 0-9', () => {
    for (let i = 0; i < 50; i++) {
      expect(copyToken()).toMatch(/^[a-z0-9]{6}$/)
    }
  })

  it('does not draw from Math.random()', () => {
    // With Math.random() pinned, a token built on it is the same every time.
    const mathRandom = vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const tokens = new Set(Array.from({ length: 20 }, () => copyToken()))

    expect(tokens.size).toBeGreaterThan(1)
    expect(mathRandom).not.toHaveBeenCalled()
  })
})
