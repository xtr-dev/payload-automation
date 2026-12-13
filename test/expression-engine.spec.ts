import { afterEach, describe, expect, it, vi } from 'vitest'

import { evaluate, resolveStepInput, StepInputExpressionError, stepInputExpression } from '../src/core/expression-engine.js'

describe('evaluate', () => {
  it('keeps the timebox isolated between overlapping cached evaluations', async () => {
    const expression = '$map([1..50000], function($value) { $value * $value })'

    // Start the long evaluation first. A timebox shared by cached expressions
    // would then be overwritten by the short call, causing this evaluation's
    // inner jsonata hooks to throw with the short call's deadline.
    const long = evaluate(expression, { trigger: {}, steps: {} }, { timeout: 10_000 })
    const short = evaluate(expression, { trigger: {}, steps: {} }, { timeout: 1 })

    await expect(short).rejects.toThrow('Expression evaluation timed out after 1ms')
    await expect(long).resolves.toHaveLength(50000)
  })

  it('stops non-terminating recursion with a depth error instead of overflowing the stack', async () => {
    const expression = '($f := function($n) { 1 + $f($n + 1) }; $f(0))'

    await expect(evaluate(expression, { trigger: {}, steps: {} })).rejects.toThrow(
      'exceeded maximum recursion depth',
    )
  })

  it('still evaluates ordinary expressions', async () => {
    await expect(evaluate('trigger.doc.title & "!"', { trigger: { doc: { title: 'Hi' } }, steps: {} })).resolves.toBe('Hi!')
  })
})

describe('step input expressions', () => {
  const context = { trigger: { doc: { id: 7, title: 'Hi' } }, steps: {} }

  it('treats a string as an expression only when the whole of it is wrapped in {{ }}', () => {
    expect(stepInputExpression('{{trigger.doc.id}}')).toBe('trigger.doc.id')
    expect(stepInputExpression('{{ trigger.doc.id }}  ')).toBe(' trigger.doc.id ')
    expect(stepInputExpression('Order {{trigger.doc.id}} confirmed')).toBeUndefined()
    expect(stepInputExpression('{{trigger.doc.id}} confirmed')).toBeUndefined()
    expect(stepInputExpression(' {{trigger.doc.id}}')).toBeUndefined()
    expect(stepInputExpression('{{}')).toBeUndefined()
  })

  it('evaluates expressions at any depth and passes everything else through as written', async () => {
    await expect(
      resolveStepInput(
        {
          id: '{{trigger.doc.id}}',
          missing: '{{trigger.doc.nothing.here}}',
          nested: { list: ['{{trigger.doc.title & "!"}}', 'plain', 3] },
          text: '{{trigger.doc.id}} is not wrapped as a whole',
        },
        context,
      ),
    ).resolves.toEqual({
      id: 7,
      missing: undefined,
      nested: { list: ['Hi!', 'plain', 3] },
      text: '{{trigger.doc.id}} is not wrapped as a whole',
    })
  })

  it('throws for an expression that does not parse, naming where it sits and not what it says', async () => {
    const failure = resolveStepInput({ body: { items: ['ok', '{{"secret-token" & (}}'] } }, context)

    await expect(failure).rejects.toBeInstanceOf(StepInputExpressionError)
    await expect(failure).rejects.toMatchObject({ inputPath: 'body.items[1]' })
    await expect(failure).rejects.toThrow(/input "body\.items\[1\]" could not be evaluated/)
    await expect(failure).rejects.not.toThrow(/secret-token/)
  })

  it('throws for an expression that fails while it runs', async () => {
    await expect(resolveStepInput({ to: '{{$uppercase(trigger.doc)}}' }, context)).rejects.toThrow(
      /input "to" could not be evaluated/,
    )
  })

  it('throws for an expression that exceeds the time limit', async () => {
    await expect(
      resolveStepInput({ slow: '{{$map([1..50000], function($value) { $value * $value })}}' }, context, { timeout: 1 }),
    ).rejects.toThrow(/input "slow" could not be evaluated: Expression evaluation timed out after 1ms/)
  })
})

describe('$uuid()', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns a version 4 UUID that does not come from Math.random()', async () => {
    // With Math.random() pinned, a generator built on it returns the same
    // value every time. Two different values show the UUID has another source.
    const mathRandom = vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const first = await evaluate('$uuid()', { trigger: {}, steps: {} })
    const second = await evaluate('$uuid()', { trigger: {}, steps: {} })

    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(second).not.toBe(first)
    expect(mathRandom).not.toHaveBeenCalled()
  })
})
