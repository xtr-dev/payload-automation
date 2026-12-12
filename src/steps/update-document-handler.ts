import type { TaskHandler } from "payload"

import { describeStepError, getRunAs } from '../core/run-as.js'
import { documentIdInput } from './document-id.js'

export const updateDocumentHandler: TaskHandler<'update-document'> = async ({ input, req }) => {
  if (!input) {
    throw new Error('No input provided')
  }

  const { id: idInput, collectionSlug, data, draft, locale } = input

  if (!collectionSlug || typeof collectionSlug !== 'string') {
    throw new Error('Collection slug is required')
  }

  // An ID, or the ID of the document or relationship value that was passed.
  // Anything else (an object without an id, a list) is refused here.
  const id = documentIdInput(idInput)

  if (id === undefined) {
    throw new Error('Document ID is required')
  }

  if (!data) {
    throw new Error('Update data is required')
  }

  // Who the workflow acts as: full access under "system", otherwise the
  // run-as user with the host's access control applied (see getRunAs).
  const { access } = getRunAs(req)

  try {
    const parsedData = typeof data === 'string' ? JSON.parse(data) : data

    const result = await req.payload.update({
      id: id.toString(),
      collection: collectionSlug,
      data: parsedData,
      draft: draft || false,
      locale: locale || undefined,
      ...access
    })

    return {
      output: {
        id: result.id,
        doc: result
      },
      state: 'succeeded'
    }
  } catch (error) {
    return {
      errorMessage: describeStepError(error, req, 'update', collectionSlug, 'Failed to update document'),
      state: 'failed'
    }
  }
}
