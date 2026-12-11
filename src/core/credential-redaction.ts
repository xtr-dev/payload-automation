/**
 * Keeps credentials out of what a workflow run stores.
 *
 * A step's input is stored on the run (`stepResults[].input`, `context`),
 * on the step's job in `payload-jobs`, and it is what later steps read as
 * `steps.<slug>.input`. Everyone who may read `workflow-runs` sees it. An
 * input that tells a step how to authenticate somewhere (a bearer token, an
 * `Authorization` header, the password in a URL) would put that credential
 * in front of all of them, so the stored copy gets a placeholder in its
 * place. The step's handler is given the real input separately (see
 * `WorkflowExecutor.executeStep`).
 *
 * The values are recognised by where they are, not by what they look like:
 * - `token`, `password` and `headerValue` inside an `authentication` object
 *   (the HTTP request step's setting, and custom steps that follow it);
 * - headers with a credential-bearing name inside a `headers` object;
 * - an `Authorization` or `Proxy-Authorization` key anywhere;
 * - the password of a URL written as `https://user:password@host/`, in any
 *   string value.
 * A credential anywhere else (a token in a query string, a secret in a
 * request body, a header with a name that says nothing) is not recognised.
 */

/** What a redacted value is replaced by. */
export const REDACTED = '[redacted]'

const AUTHENTICATION_SECRETS = new Set(['headerValue', 'password', 'token'])

/**
 * Whether a header with this name carries a credential: the standard ones
 * (`Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`) and the
 * names APIs commonly use for keys, tokens, secrets and signatures
 * (`X-API-Key`, `X-Auth-Token`, `X-Hub-Signature`, …).
 */
export const isCredentialHeader = (name: string): boolean =>
  /authorization|cookie|token|secret|api[-_]?key|password|passwd|signature|credential|session|^x-auth/i.test(name)

const isAuthorizationKey = (key: string): boolean => /^(?:proxy-)?authorization$/i.test(key)

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** A value there is something to hide in: not empty, and not already hidden. */
const holdsSecret = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== '' && value !== REDACTED

/**
 * Replaces the password in every `scheme://user:password@host` inside
 * `text`. The user name stays: it is what tells two accounts apart when
 * someone reads the run.
 */
const redactUrlPasswords = (text: string): string =>
  text.includes('://') && text.includes('@')
    ? text.replace(/([a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]*):[^\s/?#@]*@/gi, `$1:${REDACTED}@`)
    : text

/**
 * Returns `value` with the credentials described above replaced by
 * {@link REDACTED}. Nothing is changed in place: the result is a copy. A
 * value without any credential is returned as it is, so the caller can tell
 * from the identity of the result whether anything was hidden.
 */
export const redactCredentials = <T>(value: T): T => {
  // Copies by original. A copy is registered before its children are
  // visited, so an object that contains itself ends up containing its copy.
  const copies = new WeakMap<object, unknown>()
  let changed = false

  const walk = (current: unknown, parentKey: string | undefined): unknown => {
    if (typeof current === 'string') {
      const cleaned = redactUrlPasswords(current)
      changed ||= cleaned !== current
      return cleaned
    }
    if (current === null || typeof current !== 'object') {
      return current
    }
    const known = copies.get(current)
    if (known !== undefined) {
      return known
    }
    if (Array.isArray(current)) {
      const copy: unknown[] = []
      copies.set(current, copy)
      for (const item of current) {
        copy.push(walk(item, undefined))
      }
      return copy
    }
    if (!isPlainObject(current)) {
      return current
    }
    const copy: Record<string, unknown> = {}
    copies.set(current, copy)
    for (const [key, child] of Object.entries(current)) {
      const secret =
        isAuthorizationKey(key) ||
        (parentKey === 'authentication' && AUTHENTICATION_SECRETS.has(key)) ||
        (parentKey === 'headers' && isCredentialHeader(key))
      if (secret && holdsSecret(child)) {
        copy[key] = REDACTED
        changed = true
      } else {
        copy[key] = secret ? child : walk(child, key)
      }
    }
    return copy
  }

  const result = walk(value, undefined)
  return (changed ? result : value) as T
}
