import type { TaskHandler } from "payload"

import { describeStepError, getRunAs } from '../core/run-as.js'

export const createDocumentHandler: TaskHandler<'create-document'> = async ({ input, req }) => {
  if (!input) {
    throw new Error('No input provided')
  }

  const { collectionSlug, data, draft, locale } = input

  if (!collectionSlug || typeof collectionSlug !== 'string') {
    throw new Error('Collection slug is required')
  }

  if (!data) {
    throw new Error('Document data is required')
  }

  // Who the workflow acts as: full access under "system", otherwise the
  // run-as user with the host's access control applied (see getRunAs).
  const { access } = getRunAs(req)

  try {
    const parsedData = typeof data === 'string' ? JSON.parse(data) : data

    const result = await req.payload.create({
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
      errorMessage: describeStepError(error, req, 'create', collectionSlug, 'Failed to create document'),
      state: 'failed'
    }
  }
}
