import type { TaskConfig } from "payload"

import { readDocumentHandler } from "./read-document-handler.js"

export const ReadDocumentStepTask = {
  slug: 'read-document',
  handler: readDocumentHandler,
  inputSchema: [
    {
      name: 'collectionSlug',
      type: 'text',
      admin: {
        description: 'The collection slug to read from'
      },
      required: true
    },
    {
      name: 'id',
      type: 'text',
      admin: {
        description: 'The ID of a specific document to read. Use a whole-string JSONata template (e.g., "{{trigger.doc.id}}"). A relationship value works as it is, whether it is an ID or the populated document (e.g., "{{trigger.doc.author}}"). Leave empty to find multiple.'
      }
    },
    {
      name: 'where',
      type: 'json',
      admin: {
        description: 'Query conditions to find documents when ID is not provided. Use whole-string JSONata templates in values (e.g., {"category": "{{trigger.doc.category}}", "status": "published"})'
      }
    },
    {
      name: 'limit',
      type: 'number',
      admin: {
        description: 'Maximum number of documents to return (default: 10)'
      }
    },
    {
      name: 'sort',
      type: 'text',
      admin: {
        description: 'Field to sort by (prefix with - for descending order)'
      }
    },
    {
      name: 'locale',
      type: 'text',
      admin: {
        description: 'Locale for the document (if localization is enabled)'
      }
    },
    {
      name: 'depth',
      type: 'number',
      admin: {
        description: 'Depth of relationships to populate (0-10)'
      }
    }
  ],
  outputSchema: [
    {
      name: 'doc',
      type: 'json',
      admin: {
        description: 'A single document: the one with the given ID, or the first match of the query (null when nothing matched)'
      }
    },
    {
      name: 'docs',
      type: 'json',
      admin: {
        description: 'The documents found, as a list: the matches of the query (up to the limit), or the one document with the given ID'
      }
    },
    {
      name: 'totalDocs',
      type: 'number',
      admin: {
        description: 'Total number of documents matching the query, which can be more than the limit returned in docs'
      }
    }
  ]
} satisfies TaskConfig<'read-document'>