import { describe, expect, it } from 'vitest'

import { findScheduleProblem, parseSchedule } from './schedule.js'

const iso = (dates: Date[]) => dates.map((date) => date.toISOString())

describe('parseSchedule', () => {
  it('accepts steps with a numeric or missing start, as croner 9 did', () => {
    expect(findScheduleProblem('5/10 * * * *')).toBeUndefined()
    expect(findScheduleProblem('/10 * * * *')).toBeUndefined()
    expect(iso(parseSchedule('5/10 * * * *', 'UTC').nextRuns(2, new Date('2026-03-01T10:00:00Z')))).toEqual([
      '2026-03-01T10:05:00.000Z',
      '2026-03-01T10:15:00.000Z',
    ])
  })

  it('still refuses expressions croner cannot read', () => {
    expect(findScheduleProblem('every day')).toMatchObject({ field: 'schedule' })
    expect(findScheduleProblem('0 0 5-1 * *')).toMatchObject({ field: 'schedule' })
  })

  // Europe/Amsterdam skips 02:00-03:00 on 29 March 2026 and repeats
  // 02:00-03:00 on 25 October 2026. These expectations are croner 11's rules;
  // croner 9 gave different times, listed in UPGRADING.md.
  describe('around daylight saving time in Europe/Amsterdam', () => {
    it('runs a fixed-time job in the skipped hour at the end of the gap', () => {
      const cron = parseSchedule('30 2 * * *', 'Europe/Amsterdam')
      expect(iso(cron.nextRuns(2, new Date('2026-03-28T12:00:00Z')))).toEqual([
        '2026-03-29T01:00:00.000Z', // 03:00 CEST
        '2026-03-30T00:30:00.000Z', // 02:30 CEST
      ])
    })

    it('runs a fixed-time job in the repeated hour once, at the first occurrence', () => {
      const cron = parseSchedule('30 2 * * *', 'Europe/Amsterdam')
      expect(iso(cron.nextRuns(2, new Date('2026-10-24T12:00:00Z')))).toEqual([
        '2026-10-25T00:30:00.000Z', // the first 02:30, CEST
        '2026-10-26T01:30:00.000Z', // 02:30 CET
      ])
    })

    it('skips the gap for a job with a step in the minutes', () => {
      const cron = parseSchedule('*/30 2 * * *', 'Europe/Amsterdam')
      expect(iso(cron.nextRuns(1, new Date('2026-03-28T12:00:00Z')))).toEqual([
        '2026-03-30T00:00:00.000Z',
      ])
    })

    it('runs an hourly job in both copies of the repeated hour', () => {
      const cron = parseSchedule('0 * * * *', 'Europe/Amsterdam')
      expect(iso(cron.nextRuns(3, new Date('2026-10-24T23:30:00Z')))).toEqual([
        '2026-10-25T00:00:00.000Z', // 02:00 CEST
        '2026-10-25T01:00:00.000Z', // 02:00 CET
        '2026-10-25T02:00:00.000Z', // 03:00 CET
      ])
    })
  })

  it('reads ? as a plain wildcard', () => {
    expect(iso(parseSchedule('0 ? * * *', 'UTC').nextRuns(2, new Date('2026-03-01T10:30:00Z')))).toEqual([
      '2026-03-01T11:00:00.000Z',
      '2026-03-01T12:00:00.000Z',
    ])
  })
})
