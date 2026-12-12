/**
 * What a value says about the document it refers to.
 *
 * - `id`: the value is an ID or carries one. `id` has the type it had in the
 *   value (a number stays a number).
 * - `empty`: there is no reference at all (`undefined`, `null` or `''`), as
 *   in a relationship field nobody filled in.
 * - `invalid`: the value is something else, and `found` says what, in words
 *   that fit after "got" in an error message.
 */
export type RelationshipIdResult =
  | { found: string; kind: 'invalid' }
  | { id: number | string; kind: 'id' }
  | { kind: 'empty' }

const EMPTY: RelationshipIdResult = { kind: 'empty' }

/**
 * The hex string of a MongoDB ObjectId instance, or undefined for any other
 * value. Recognised by the marker the `bson` package puts on its instances,
 * so this works without depending on `bson` and across copies of it.
 */
const objectIdString = (value: object): string | undefined => {
  const candidate = value as { _bsontype?: unknown; toHexString?: unknown }
  if (
    (candidate._bsontype === 'ObjectId' || candidate._bsontype === 'ObjectID') &&
    typeof candidate.toHexString === 'function'
  ) {
    return String(candidate.toHexString())
  }
  return undefined
}

/**
 * Read the ID out of the value of a Payload relationship or upload field,
 * whichever shape Payload delivered it in:
 *
 * - an ID (string or number);
 * - a populated document (`{ id, ... }`);
 * - the value of a relationship to several collections,
 *   `{ relationTo, value }`, where `value` is again an ID or a document;
 * - a MongoDB ObjectId instance, which becomes its 24-character hex string,
 *   the form Payload itself uses for IDs.
 *
 * Arrays are not handled here: a `hasMany` field is a list of such values,
 * and what to do with a list differs per caller.
 */
export const readRelationshipId = (value: unknown): RelationshipIdResult => {
  if (value === undefined || value === null || value === '') {
    return EMPTY
  }
  if (typeof value === 'string') {
    return { id: value, kind: 'id' }
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { id: value, kind: 'id' } : { found: `the number ${value}`, kind: 'invalid' }
  }
  if (Array.isArray(value)) {
    return { found: 'a list', kind: 'invalid' }
  }
  if (typeof value !== 'object') {
    return { found: `a ${typeof value}`, kind: 'invalid' }
  }

  const hex = objectIdString(value)
  if (hex !== undefined) {
    return { id: hex, kind: 'id' }
  }

  const record = value as Record<string, unknown>
  const { id } = record
  if (id !== undefined && id !== null && id !== '') {
    // A document's own id is an ID, never another document.
    if (typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id))) {
      return { id, kind: 'id' }
    }
    const idHex = typeof id === 'object' ? objectIdString(id) : undefined
    return idHex !== undefined
      ? { id: idHex, kind: 'id' }
      : { found: 'an object whose "id" is not an ID', kind: 'invalid' }
  }

  // Checked after `id`, so that a document with fields that happen to be
  // called `relationTo` and `value` is still read as a document.
  if (typeof record.relationTo === 'string' && 'value' in record) {
    return readRelationshipId(record.value)
  }

  return { found: 'an object without an "id"', kind: 'invalid' }
}
