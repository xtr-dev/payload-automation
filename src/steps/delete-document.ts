import type { TaskConfig } from "payload"

import { deleteDocumentHandler } from "./delete-document-handler.js"

export const DeleteDocumentStepTask = {
  slug: 'delete-document',
  handler: deleteDocumentHandler,
  inputSchema: [
    {
      name: 'collectionSlug',
      type: 'text',
      admin: {
        description: 'The collection slug to delete from'
      },
      required: true
    },
    {
      name: 'id',
      type: 'text',
      admin: {
        description: 'The ID of a specific document to delete. Use a whole-string JSONata template (e.g., "{{trigger.doc.id}}"). A relationship value works as it is, whether it is an ID or the populated document. Leave empty to delete multiple.'
      }
    },
    {
      name: 'where',
      type: 'json',
      admin: {
        description: 'Query conditions to find documents to delete when ID is not provided. Use whole-string JSONata templates in values (e.g., {"author": "{{trigger.doc.author}}"})'
      }
    }
  ],
  outputSchema: [
    {
      name: 'doc',
      type: 'json',
      admin: {
        description: 'The deleted document(s)'
      }
    },
    {
      name: 'deletedCount',
      type: 'number',
      admin: {
        description: 'Number of documents deleted'
      }
    }
  ]
} satisfies TaskConfig<'delete-document'>