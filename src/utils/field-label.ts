import type { SanitizedCollectionConfig, ValidationFieldError } from 'payload'

type Label = ValidationFieldError['label']

interface LabelledField {
  flattenedFields?: LabelledField[]
  label?: unknown
  name?: string
}

const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * The label of the field at `path` in a collection, for the `label` of a
 * validation error thrown from a hook.
 *
 * Payload names the invalid field in the error's message ("The following
 * field is invalid: Webhook Secret"), which is what the admin panel shows in
 * a toast and what an API client reads first. It takes the name from the
 * error's `label` and falls back to the `path`, the raw field name. Payload's
 * own field validation passes the field's label; an error built in a hook
 * has to do the same to read the same way.
 *
 * A path into an array (`steps.0.slug`) is labelled as Payload labels it:
 * the array's label with the row number counted from 1, then the field
 * (`Steps 1 > Slug`). Returns `undefined`, which leaves Payload its fallback,
 * when a segment has no field or no label. Only the top-level field may have
 * a label that is not plain text (a function or a record per language);
 * nested ones are joined as text.
 */
export const fieldErrorLabel = (
  collection: Pick<SanitizedCollectionConfig, 'flattenedFields'> | undefined,
  path: string
): Label | undefined => {
  let fields = collection?.flattenedFields as LabelledField[] | undefined
  const parts: unknown[] = []
  for (const segment of path.split('.')) {
    if (/^\d+$/.test(segment)) {
      const last = parts.length - 1
      if (typeof parts[last] !== 'string') {
        return undefined
      }
      parts[last] = `${parts[last]} ${Number(segment) + 1}`
      continue
    }
    const field = fields?.find((candidate) => candidate.name === segment)
    if (!field || field.label === undefined || field.label === null || field.label === false) {
      return undefined
    }
    parts.push(field.label)
    fields = field.flattenedFields
  }
  if (parts.length === 1) {
    return typeof parts[0] === 'string' ? capitalize(parts[0]) : (parts[0] as Label)
  }
  return parts.every((part) => typeof part === 'string')
    ? parts.map((part) => capitalize(part)).join(' > ')
    : undefined
}
