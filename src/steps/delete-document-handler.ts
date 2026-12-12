import type { TaskHandler } from "payload"

import { describeStepError, getRunAs } from '../core/run-as.js'
import { documentIdInput } from './document-id.js'

export const deleteDocumentHandler: TaskHandler<'delete-document'> = async ({ input, req }) => {
  if (!input) {
    throw new Error('No input provided')
  }

  const { id: idInput, collectionSlug, where } = input

  if (!collectionSlug || typeof collectionSlug !== 'string') {
    throw new Error('Collection slug is required')
  }

  // An ID, or the ID of the document or relationship value that was passed.
  // Anything else (an object without an id, a list) is refused here.
  const id = documentIdInput(idInput)

  // Who the workflow acts as: full access under "system", otherwise the
  // run-as user with the host's access control applied (see getRunAs).
  const { access } = getRunAs(req)

  try {
    // If ID is provided, delete by ID
    if (id !== undefined) {
      const result = await req.payload.delete({
        id: id.toString(),
        collection: collectionSlug,
        ...access
      })

      return {
        output: {
          deletedCount: 1,
          doc: result
        },
        state: 'succeeded'
      }
    }

    // Otherwise, delete multiple documents
    if (!where) {
      throw new Error('Either ID or where conditions must be provided')
    }

    const parsedWhere = typeof where === 'string' ? JSON.parse(where) : where

    // First find the documents to delete
    const toDelete = await req.payload.find({
      collection: collectionSlug,
      limit: 1000, // Set a reasonable limit
      ...access,
      where: parsedWhere
    })

    // Delete each document
    const deleted = []
    for (const doc of toDelete.docs) {
      const result = await req.payload.delete({
        id: doc.id,
        collection: collectionSlug,
        ...access
      })
      deleted.push(result)
    }

    return {
      output: {
        deletedCount: deleted.length,
        doc: deleted
      },
      state: 'succeeded'
    }
  } catch (error) {
    return {
      errorMessage: describeStepError(error, req, 'delete', collectionSlug, 'Failed to delete document(s)'),
      state: 'failed'
    }
  }
}
