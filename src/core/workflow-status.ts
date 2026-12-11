import type { Payload, Where } from 'payload'

/**
 * Whether a workflow may run, as far as its draft state goes.
 *
 * The workflows collection has drafts. What the plugin reads is always the
 * document in the collection itself, never a version (no read passes
 * `draft: true`), and Payload keeps that document as follows:
 * - a workflow that was never published, or was unpublished, is stored with
 *   `_status: 'draft'`;
 * - a published workflow is stored with `_status: 'published'`, and stays
 *   that way when somebody saves a newer draft of it: the draft only exists
 *   as a version, and the collection keeps the published content.
 *
 * So "run published workflows only" comes down to leaving out the documents
 * whose `_status` is `'draft'`, and a published workflow with unpublished
 * changes runs as it was published. A document without the field is not a
 * draft: only an explicit `'draft'` keeps a workflow from running.
 */
export const isDraftWorkflow = (workflow: unknown): boolean =>
  (workflow as { _status?: unknown } | null | undefined)?._status === 'draft'

/**
 * The query constraint that leaves draft workflows out of the workflows a
 * trigger starts (see `isDraftWorkflow`).
 */
export const NOT_A_DRAFT: Where = { _status: { not_equals: 'draft' } }

/** Why a draft workflow was not run, for errors, results and log lines. */
export const draftWorkflowMessage = (workflowId: number | string): string =>
  `Workflow ${String(workflowId)} is a draft. Only published workflows run: publish it in the admin panel, or save it with _status: 'published'.`

/** How many workflow names the startup warning lists before it says "and N more". */
const MAX_LISTED_DRAFTS = 10

/**
 * Warns once at startup when enabled workflows are drafts, with their count
 * and names. Such a workflow looks switched on in the admin panel and never
 * runs, which is easy to miss: up to 0.9.0 drafts ran like published
 * workflows, and a workflow created through the Local API without
 * `_status: 'published'` is a draft.
 *
 * Only advice: when the workflows cannot be read the plugin starts as it
 * would have without the check, and `logger.debug` says why.
 */
export const warnAboutEnabledDrafts = async (payload: Payload, logger: Payload['logger']): Promise<void> => {
  try {
    const { docs, totalDocs } = await payload.find({
      collection: 'workflows',
      depth: 0,
      limit: MAX_LISTED_DRAFTS,
      select: { name: true, slug: true },
      where: { and: [{ enabled: { equals: true } }, { _status: { equals: 'draft' } }] },
    })
    if (totalDocs === 0) {
      return
    }
    const names = docs.map((workflow) => `"${String(workflow.name ?? workflow.slug ?? workflow.id)}"`).join(', ')
    const more = totalDocs > docs.length ? ` and ${totalDocs - docs.length} more` : ''
    logger.warn(
      { draftWorkflows: totalDocs },
      `${totalDocs} enabled workflow${totalDocs === 1 ? ' is a draft and does' : 's are drafts and do'} not run: ${names}${more}. ` +
      `Only published workflows run. Publish them in the admin panel or with payload.update({ collection: 'workflows', id, data: { _status: 'published' } }).`
    )
  } catch (error) {
    logger.debug(
      { error: error instanceof Error ? error.message : 'Unknown error' },
      'Could not check for enabled workflows that are drafts'
    )
  }
}
