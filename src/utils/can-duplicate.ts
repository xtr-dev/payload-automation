/**
 * Whether the permissions the admin panel holds for the logged-in user allow
 * duplicating a workflow: creating workflows, and creating the step and
 * trigger documents a duplicate gets copies of.
 *
 * `permissions` is the value of `useAuth().permissions`. Payload has stored
 * an allowed operation as `true` and, in earlier 3.x versions, as
 * `{ permission: true }`; both are read. Anything else, a missing collection
 * included, counts as not allowed, so the banner on a read-only workflow
 * never advises a duplicate that would be refused.
 */
export const canDuplicateWorkflow = (permissions: unknown): boolean => {
  const collections = (permissions as { collections?: Record<string, { create?: unknown } | undefined> } | null | undefined)
    ?.collections
  return ['workflows', 'automation-steps', 'automation-triggers'].every((slug) => {
    const create = collections?.[slug]?.create
    return create === true || (create as { permission?: unknown } | null | undefined)?.permission === true
  })
}
