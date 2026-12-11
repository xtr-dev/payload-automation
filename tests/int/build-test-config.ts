import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig } from 'payload'
import type { Config, DatabaseAdapterObj, Payload, SanitizedConfig, TaskConfig } from 'payload'

import { workflowsPlugin } from '../../src/plugin/index.js'
import type { SeedWorkflow, WorkflowsPluginConfig } from '../../src/plugin/config-types.js'

export const noopTask: TaskConfig<string> = {
  slug: 'noop-step',
  label: 'No-op',
  handler: () => Promise.resolve({ output: {}, state: 'succeeded' }),
}

/**
 * The database a test runs on when it does not pass its own `db`: the one
 * `DATABASE_ADAPTER` selects (`sqlite` by default, `postgres` or `mongodb`
 * on the server of `DATABASE_URI`), set up by `@xtr-dev/payload-tx/testing`.
 * Every config gets an empty database of its own.
 *
 * `dbFile` is the SQLite file, which tests make unique per Payload instance
 * and remove afterwards. On Postgres and MongoDB it only serves as the name
 * that tells one config's database from another's, so two instances built
 * with the same `dbFile` share their data on every adapter.
 *
 * With `transactions: true` SQLite uses transactions too, which it does not
 * by default. Postgres and a MongoDB replica set always do, and that is the
 * behaviour the trigger hooks have to cope with.
 */
const testDatabase = (dbFile: string, options: { transactions?: boolean } = {}): DatabaseAdapterObj =>
  testDatabaseAdapter({
    // The collections and indexes are waited for in `waitForDatabaseSchema`
    // below, once Payload has connected, so the adapter does not have to
    // build the indexes a second time while it connects.
    mongodb: { ensureIndexes: false },
    name: dbFile,
    sqlite: { client: { url: `file:${dbFile}` } },
    transactions: options.transactions,
  })

/**
 * Waits until a freshly initialised MongoDB database has all its collections
 * and indexes. Mongoose creates them in the background after connecting, and
 * MongoDB aborts a transaction that writes to a collection while it is being
 * created or indexed ("catalog changes; please retry"). Does nothing on other
 * adapters, whose schema is complete when `getPayload` resolves.
 */
export const waitForDatabaseSchema = async (payload: Payload): Promise<void> => {
  const db = payload.db as unknown as {
    connection?: { models?: Record<string, { createCollection: () => Promise<unknown>; init: () => Promise<unknown> }> }
    name?: string
  }
  if (db.name !== 'mongoose') {
    return
  }
  for (const model of Object.values(db.connection?.models ?? {})) {
    await model.createCollection()
    await model.init()
  }
}

export const buildTestConfig = (options: {
  /** Database adapter to use instead of the default one (see `testDatabase`). */
  db?: DatabaseAdapterObj
  dbFile: string
  /** Plugins applied after the workflows plugin, e.g. to add host hooks to its collections. */
  extraPlugins?: Config['plugins']
  /** Payload `jobs` config; Payload's defaults apply when omitted. */
  jobs?: Config['jobs']
  /** Plugins applied before the workflows plugin, e.g. to add a collection it registers trigger hooks on. */
  prePlugins?: Config['plugins']
  /** Extra plugin options, merged over the defaults below. */
  pluginOptions?: Partial<WorkflowsPluginConfig>
  seedWorkflows?: SeedWorkflow[]
  /**
   * `true` for tests that need a request inside a database transaction on
   * every adapter: it turns transactions on for SQLite, which has none by
   * default. Ignored when `db` is given.
   */
  transactions?: boolean
}): Promise<SanitizedConfig> =>
  buildConfig({
    // Payload otherwise spawns a detached `payload generate:types` process on
    // every init; with one init per test those pile up and outlive the run.
    typescript: { autoGenerate: false },
    collections: [
      {
        slug: 'posts',
        fields: [],
      },
      // Declared here (rather than left to Payload's default) so that plugin
      // options can register trigger hooks on an auth collection.
      {
        slug: 'users',
        auth: true,
        fields: [],
      },
    ],
    globals: [
      {
        slug: 'settings',
        fields: [],
      },
    ],
    db: options.db ?? testDatabase(options.dbFile, { transactions: options.transactions }),
    plugins: [
      ...(options.prePlugins ?? []),
      workflowsPlugin({
        collectionTriggers: { posts: true },
        globalTriggers: { settings: true },
        seedWorkflows: options.seedWorkflows,
        steps: [noopTask],
        ...options.pluginOptions,
      }),
      ...(options.extraPlugins ?? []),
    ],
    ...(options.jobs ? { jobs: options.jobs } : {}),
    // Runs before the plugin seeds workflows (plugins call the incoming
    // onInit first), so no test writes to a half-built MongoDB database.
    onInit: waitForDatabaseSchema,
    secret: 'test-secret-key',
  })
