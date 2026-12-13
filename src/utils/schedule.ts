import { Cron } from 'croner'

/**
 * Builds the croner instance for a trigger's schedule without starting a
 * timer: croner only schedules work when it is given a callback.
 * Throws when the expression or the timezone is invalid.
 */
export const parseSchedule = (schedule: string, timezone?: null | string): Cron =>
  new Cron(schedule, timezone ? { timezone } : {})

/**
 * Says what is wrong with a trigger's schedule, and which of the two fields
 * it is about, or returns undefined when croner understands `schedule` and
 * `timezone` is a valid IANA zone. Used to validate triggers on save, where
 * the field decides under which input the admin form shows the message.
 */
export const findScheduleProblem = (
  schedule: string,
  timezone?: null | string
): { field: 'schedule' | 'timezone'; message: string } | undefined => {
  let cron: Cron
  try {
    cron = parseSchedule(schedule, timezone)
  } catch (error) {
    return {
      field: 'schedule',
      message: `Invalid cron expression "${schedule}": ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  try {
    // croner only applies the timezone when computing a run, so an unknown
    // zone surfaces here rather than in the constructor.
    cron.nextRun()
  } catch (error) {
    return {
      field: 'timezone',
      message: `Invalid timezone "${timezone}": ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  return undefined
}
