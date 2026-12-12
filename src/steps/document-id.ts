import { readRelationshipId } from '../utils/relationship-id.js'

/**
 * The step types whose `id` input names the one document the step reads,
 * updates or deletes.
 */
const DOCUMENT_ID_STEP_TYPES: ReadonlySet<string> = new Set(['delete-document', 'read-document', 'update-document'])

/**
 * Thrown when the `id` input of a document step does not name a document.
 * The message names the input and says what it held instead.
 *
 * @internal Exported for the tests; no other module imports it.
 */
export class DocumentIdInputError extends Error {
  constructor(reason: string) {
    super(`Input "id" ${reason}`)
    this.name = 'DocumentIdInputError'
  }
}

/**
 * The document ID in the `id` input of a read, update or delete step, or
 * undefined when the input is empty (`undefined`, `null` or `''`).
 *
 * The input may be an ID, a populated document or a `{ relationTo, value }`
 * relationship value, so `{{trigger.doc.author}}` works whether the trigger
 * delivered the author as an ID or as a document. The ID keeps its type.
 *
 * Throws a `DocumentIdInputError` for anything else (a list, a boolean, an
 * object without an `id`). Such a value used to be turned into the text
 * `[object Object]` and looked up as if it were an ID.
 */
export const documentIdInput = (value: unknown): number | string | undefined => {
  const result = readRelationshipId(value)
  if (result.kind === 'id') {
    return result.id
  }
  if (result.kind === 'empty') {
    return undefined
  }
  throw new DocumentIdInputError(
    `is not a document ID: got ${result.found}. Pass an ID, a document or a relationship value`
  )
}

/**
 * Check the `id` input of a read, update or delete step after its
 * expressions were evaluated, and return the input with `id` reduced to the
 * ID. Inputs of other step types are returned as they are.
 *
 * `config` is the step's configuration before evaluation. It is what tells
 * a step without an `id` (a read or delete by `where`) from a step whose
 * `id` came out empty: `{{trigger.doc.author}}` on a document without an
 * author. The second is refused with a `DocumentIdInputError`, because the
 * step would otherwise fall back to its `where` input, and a read step
 * without `where` returns the first documents of the collection as if they
 * were the one that was asked for.
 */
export const resolveDocumentIdInput = (
  stepType: string,
  config: Record<string, unknown>,
  input: Record<string, unknown>
): Record<string, unknown> => {
  if (!DOCUMENT_ID_STEP_TYPES.has(stepType)) {
    return input
  }
  const configured = config.id
  if (configured === undefined || configured === null || configured === '') {
    return input
  }
  const id = documentIdInput(input.id)
  if (id === undefined) {
    throw new DocumentIdInputError(
      'is empty: its expression evaluated to no value, so there is no document to act on'
    )
  }
  return { ...input, id }
}
