import type {CollectionConfig, GlobalConfig, PayloadRequest, TaskConfig} from "payload"

/**
 * A workflow defined in code and created (or brought back in line) on startup.
 *
 * `slug`, `name`, `description`, `triggers` and `steps` are always written.
 * The optional settings (`errorHandling`, `maxRetries`, `retryDelay`,
 * `timeout`, `discardRunWhen`, and a step's `retryOnFailure`, `maxRetries`,
 * `retryDelay`) are
 * only managed when the definition declares them: a declared setting is
 * written on create and restored on startup when the stored value differs,
 * an omitted one gets the collection's default on create and is left as
 * stored afterwards.
 */
export type SeedWorkflow = {
  slug: string
  name: string
  description?: string
  triggers: Array<{
    type: string
    parameters?: Record<string, any>
    condition?: string
  }>
  steps: Array<{
    name: string
    slug?: string  // Optional: the slugified name if not provided. Must be unique within the workflow.
    type: string
    input?: Record<string, any>
    dependencies?: string[]  // Array of step slugs
    condition?: string
    /**
     * Retry this step when it fails, with the step's own `maxRetries` and
     * `retryDelay` instead of the workflow's. Stored on the step's
     * `automation-steps` document.
     */
    retryOnFailure?: boolean
    /**
     * Retries after the first failed attempt (3 means up to 4 attempts).
     * Only used with `retryOnFailure: true`. Collection default: 3.
     */
    maxRetries?: number
    /**
     * Milliseconds to wait before each retry. Only used with
     * `retryOnFailure: true`. Collection default: 1000.
     */
    retryDelay?: number
  }>
  /**
   * What happens when a step fails after its last attempt: `'stop'` fails
   * the run, `'continue'` runs the remaining steps that do not depend on the
   * failed one, `'retry'` retries every step with the workflow's `maxRetries`
   * and `retryDelay` and then stops. Collection default: `'stop'`.
   */
  errorHandling?: 'continue' | 'retry' | 'stop'
  /**
   * Retries per failed step when `errorHandling` is `'retry'` (3 means up to
   * 4 attempts). Collection default: 3.
   */
  maxRetries?: number
  /**
   * Milliseconds to wait before each retry when `errorHandling` is
   * `'retry'`. Collection default: 1000.
   */
  retryDelay?: number
  /**
   * Maximum duration of a whole run in milliseconds, retries and their
   * delays included; `0` for no limit. Collection default: 300000.
   */
  timeout?: number
  /**
   * JSONata expression (bare, no `{{ }}`) evaluated when a run finishes
   * without a failed step. When true, the run is deleted instead of kept in
   * `workflow-runs`. For workflows that often have nothing to do, e.g.
   * `'steps.release.output.released = 0'` on a scheduled cleanup. Failed
   * runs are always kept. Collection default: empty (keep every run).
   */
  discardRunWhen?: string
  /**
   * Whose access the steps act with. A seeded workflow runs as `'system'`
   * (full access) unless it declares `'trigger-user'`: the user whose
   * request fired the trigger, or public access when nobody was logged in.
   * `'trigger-user'` cannot be combined with a scheduled or webhook trigger.
   * `'author'` is not available here: a workflow defined in code was saved
   * by nobody, so there is no user to run as, and such a definition is
   * rejected with a `Failed to seed workflow` error.
   */
  runAs?: 'system' | 'trigger-user'
}

/**
 * Slugs of the collections registered by the plugin.
 */
export type AutomationCollectionSlug =
    | 'workflows'
    | 'automation-triggers'
    | 'automation-steps'
    | 'workflow-runs'

/**
 * The field policy of one collection or global: an allowlist or a denylist
 * of field paths, never both (see `fieldPolicy`).
 */
export type FieldPolicyRule =
  | { allow: string[]; deny?: never }
  | { allow?: never; deny: string[] }

/**
 * Plugin configuration for the workflows automation plugin.
 */
export type WorkflowsPluginConfig<
    TCollection extends string = string,
    TGlobal extends string = string
> = {
    /**
     * Whether the plugin is enabled. Defaults to true.
     */
    enabled?: boolean

    /**
     * Collection triggers configuration.
     * Keys are collection slugs, values configure which hooks to listen to.
     * Set to `true` to enable all default hooks (afterChange, afterDelete, afterRead).
     *
     * A registered hook only does work when an `automation-triggers` document
     * listens to it: the trigger list is cached (see `triggerCacheTTL`), so an
     * unused hook such as afterRead costs an in-memory lookup per call, not a
     * database query. List hooks explicitly (e.g. `{ afterChange: true }`) to
     * skip registering the others altogether.
     */
    collectionTriggers?: {
        [key in TCollection]?: {
        [key in keyof CollectionConfig['hooks']]?: true
    } | true
    }

    /**
     * Global triggers configuration.
     * Keys are global slugs, values configure which hooks to listen to.
     * Set to `true` to enable all default hooks (afterChange, afterRead).
     */
    globalTriggers?: {
        [key in TGlobal]?: {
        [key in keyof GlobalConfig['hooks']]?: true
    } | true
    }

    /**
     * Step task configurations.
     * These are the step types available for use in workflows.
     * Optional: without it the plugin still registers its collections and
     * trigger hooks, but no step types exist until some are passed in.
     * The built-in tasks (HttpRequestStepTask etc.) are exported from
     * '@xtr-dev/payload-automation/server' and must be passed explicitly.
     */
    steps?: TaskConfig<string>[]

    /**
     * Seed workflows to create on plugin initialization.
     * These workflows are read-only and serve as templates.
     */
    seedWorkflows?: SeedWorkflow[]

    /**
     * Per-collection access overrides for the automation collections.
     *
     * By default every operation on the automation collections — reads
     * included — requires an authenticated user from the admin user
     * collection (`config.admin.user`). Workflow documents execute HTTP
     * requests and document writes with the host application's privileges,
     * and step configs and run records can hold credentials and response
     * bodies, so Payload's "any logged-in user" default is not safe here.
     *
     * Each key replaces the default access function for that operation on
     * that collection; operations left out keep the secure default. Plugin
     * internals (seeding, execution, usage counts) use the Local API and
     * are unaffected by these functions.
     *
     * Overrides decide who may perform an operation; they do not switch off
     * the read-only locks. Update and delete on `workflows` still refuse
     * stored `readOnly: true` workflows, and update and delete on
     * `automation-triggers` and `automation-steps` still refuse documents a
     * read-only workflow references: the lock is ANDed with the override
     * (a `Where` it returns is combined with the override's result).
     */
    access?: Partial<Record<AutomationCollectionSlug, Partial<CollectionConfig['access']>>>

    /**
     * Where workflow steps run once a trigger fires.
     *
     * - `mode: 'inline'` (default): steps run inside the hook or call that
     *   fired the trigger, so e.g. a payment webhook's request waits for every
     *   step to finish. A hook that runs inside a database transaction
     *   (always on Postgres, on MongoDB with a replica set) starts the
     *   workflow when that transaction has committed, and not at all when it
     *   is rolled back; the triggering operation still waits for the steps.
     * - `mode: 'queue'`: the trigger only records a `pending` workflow run and
     *   queues one `automation-workflow-run` job on `queue` (Payload's
     *   `'default'` queue when omitted). The steps run when your job runner
     *   processes that queue (`jobs.autoRun`, `payload jobs:run`, or
     *   `payload.jobs.run()`), so nothing runs until one is set up. Queued
     *   steps see the stored `triggerData` snapshot instead of the live hook
     *   arguments, and run with the job runner's request rather than the
     *   triggering user's. Whose access the steps act with is the workflow's
     *   "Run as" setting in both modes.
     * - `maxInProcessRetryDelay` (milliseconds, default 5000): the longest
     *   wait between two attempts of a retried step that a queued run sleeps
     *   through inside its job. For a longer `retryDelay` the run is saved as
     *   `pending` and a new `automation-workflow-run` job is queued with
     *   `waitUntil` set to the retry time, so no job-runner slot is held
     *   while waiting. Only applies with `mode: 'queue'`: an inline run has
     *   no job runner to resume it and always waits in the triggering call.
     */
    execution?: {
        maxInProcessRetryDelay?: number
        mode?: 'inline' | 'queue'
        queue?: string
    }

    /**
     * Limits on workflows that are started by the steps of workflows.
     *
     * A step that writes a document fires that collection's hooks, which
     * start workflows like any other write. Without a limit, a workflow that
     * changes the collection it listens to starts itself again from its own
     * step, forever, and two workflows that change each other's collections
     * keep each other going.
     *
     * - `allowSelfTrigger`: let a step start the workflow it belongs to.
     *   Default `false`: a change made by a step of a workflow never starts
     *   that same workflow. With `true` such a workflow starts itself, up to
     *   `maxDepth` times in a row.
     * - `maxDepth`: how many levels of workflows starting workflows are
     *   allowed. A run started by a user's change, a webhook, a schedule or
     *   a call from code is at depth 0; a run started by one of its steps is
     *   at depth 1, and so on. A workflow that would run deeper than this is
     *   not started and a warning is logged. Default `5`; `0` removes the
     *   limit.
     *
     * Both rules follow the request a step is given. A custom step that
     * calls the Local API without passing on its `req` is not seen by them.
     */
    loopGuard?: {
        allowSelfTrigger?: boolean
        maxDepth?: number
    }

    /**
     * Firing of `scheduled` (cron) triggers.
     *
     * The plugin registers the `automation-scheduled-triggers` job task with a
     * Payload `schedule`, so Payload's scheduler queues it every `tick` on
     * `queue`. Each run fires the scheduled triggers that came due since they
     * last fired (at most once each, however many occurrences were missed).
     * Nothing fires unless the host runs Payload's job queue with scheduling:
     * `jobs.autoRun` on a long-running server (in Next.js, Payload must also
     * be loaded with `getPayload({ config, cron: true })` for the autoRun
     * crons to start), or a cron calling `GET /api/payload-jobs/run` (see the
     * README).
     *
     * - `tick`: how often to look for due triggers, as a cron expression
     *   (an optional leading seconds field is supported). A trigger can fire
     *   no more precisely than this. Default: `'* * * * *'` (every minute).
     * - `queue`: the jobs queue the task is scheduled on. Default: `'default'`.
     *
     * Set to `false` to register no task; scheduled triggers then only fire
     * when `runScheduledTriggers(payload)` is called.
     */
    scheduledTriggers?: false | {
        queue?: string
        tick?: string
    }

    /**
     * Leave the triggering user out of what is stored on `workflow-runs`.
     * When `true`, every `user` object outside the document being acted on
     * (`req.user`, the trigger's own `user`, afterMe's `response.user`,
     * afterOperation's `result.user`) is dropped from `triggerData`, `context`
     * and `inputs`, and `triggeredBy` stores a `<collection>:<id>` reference
     * instead of the user's email. `user` fields inside `doc`, `previousDoc`,
     * `originalDoc` and `data` are document content and are kept.
     *
     * Independent of this option, secrets are never stored: auth fields
     * (`hash`, `salt`, `password`, `resetPasswordToken`,
     * `resetPasswordExpiration`, `_verificationToken`, `apiKey`, `apiKeyIndex`)
     * are dropped everywhere, including inside the document, and session
     * tokens (`token`, `refreshToken`) are dropped outside the document. The live
     * context that trigger conditions and inline steps evaluate is unchanged.
     *
     * Step inputs and outputs are cleaned before they reach the step's job,
     * the run (`stepResults`, `outputs`, `context`) or later steps: auth
     * secrets are always dropped, and with this option step input
     * expressions see `trigger.user`, `trigger.req.user`,
     * `trigger.response.user` and `trigger.result.user` as undefined, so the
     * acting user (or any of its fields) cannot be copied into a step.
     * Trigger and step conditions still see the full context.
     *
     * Stripping works on object keys, so a scalar picked out explicitly, such
     * as `{{trigger.previousDoc.hash}}` or `{{trigger.req.user.email}}`
     * without this option, is stored like any other value. The output a task
     * returns is also recorded by Payload's job runner in the job's
     * `payload-jobs` log before the plugin sees it; that copy is not cleaned
     * (with Payload's default `deleteJobOnComplete` the job row is deleted
     * once it succeeds).
     *
     * Defaults to `false`.
     */
    stripUserData?: boolean

    /**
     * Which fields of your documents workflows may see. One rule per
     * collection or global, either of two kinds:
     *
     * - `{ allow: [...] }`: an allowlist. Workflows see only the listed
     *   fields of that collection, plus `id`, `createdAt`, `updatedAt` and
     *   the draft state `_status` (and, inside arrays and blocks, each row's
     *   `id` and `blockType`).
     *   Every other field is absent, also ones added to the collection later:
     *   absent from trigger and step conditions, from step inputs and
     *   outputs, from stored runs and from job logs. For collections that
     *   hold secrets.
     * - `{ deny: [...] }`: a denylist. The listed fields are left out of what
     *   is stored (runs, step inputs that copy a document, step outputs, job
     *   logs). A condition or step input of an inline run can still read one
     *   by naming it, unless `hideFromExpressions` is set. For the odd field
     *   in an otherwise harmless collection.
     *
     * A rule with both `allow` and `deny` is rejected when the config is
     * built, and so is an allowlist for a slug that `redactFields` also
     * lists. Collections and globals without a rule are not touched.
     *
     * Paths use dot notation (`'payment.method'`). A path through an array
     * or blocks field applies to every row (`'items.sku'`); a path to a
     * group, array, blocks field or named tab covers everything below it.
     *
     * A rule belongs to the collection, not to the place a document enters
     * a workflow: it applies to the trigger's document, to the output of the
     * built-in document steps, and to every document populated inside those
     * through a relationship, upload or join field (also inside groups,
     * arrays, blocks, tabs, localized fields and rich text), to any depth.
     * A path written through a relationship field (`'customer.email'` in the
     * rule of `orders`) narrows the populated document to that path, and the
     * rule of the document's own collection (`customers`) applies as well.
     *
     * - `hiddenFields: true`: for every collection and global, also leave
     *   out the fields its config restricts: `hidden: true`, or any
     *   `access.read` function. The function is not called, because a run is
     *   read by other people than the one who triggered it. Wins over an
     *   allowlist that names such a field.
     * - `hideFromExpressions: true`: remove denied and hidden fields from the
     *   live context too, so no condition or step input can read them.
     *   Allowlists always behave this way.
     *
     * Not covered, because the plugin cannot know which collection a value
     * belongs to: the `data` of manual, webhook and scheduled triggers, and
     * the output of custom steps and of the HTTP request step. A custom step
     * that returns documents can call `applyFieldPolicy` on them.
     *
     * Defaults to no policy.
     */
    fieldPolicy?: {
        collections?: { [key in TCollection]?: FieldPolicyRule }
        globals?: { [key in TGlobal]?: FieldPolicyRule }
        hiddenFields?: boolean
        hideFromExpressions?: boolean
    }

    /**
     * The earlier form of `fieldPolicy`, kept working as it was: every list
     * is a denylist. `redactFields.collections.orders: ['accessToken']` is
     * the same as `fieldPolicy.collections.orders: { deny: ['accessToken'] }`,
     * and `hiddenFields` and `hideFromExpressions` mean the same in both.
     * The two options can be used together; a slug that has an allowlist in
     * `fieldPolicy` must not be listed here.
     */
    redactFields?: {
        collections?: { [key in TCollection]?: string[] }
        globals?: { [key in TGlobal]?: string[] }
        hiddenFields?: boolean
        hideFromExpressions?: boolean
    }

    /**
     * Settings for the per-workflow "Run as" field, which decides whose
     * access a workflow's steps act with: its `author` (the user who last
     * saved it), the `trigger-user`, or `system` (full access).
     *
     * - `allowSystem`: who may save a workflow that runs as `system` through
     *   the admin panel, REST or GraphQL. Called with the request on create
     *   and on every update of a workflow whose resulting mode is `system`,
     *   also when another field is what changed. Without it nobody may:
     *   such a save is refused with a validation error on `runAs`.
     *   Code that calls the Local API without `overrideAccess: false` is not
     *   asked; that is how seeded workflows are saved as `system`.
     *
     * @example
     * ```typescript
     * runAs: { allowSystem: ({ req }) => req.user?.role === 'super-admin' }
     * ```
     */
    runAs?: {
        allowSystem?: (args: { req: PayloadRequest }) => boolean | Promise<boolean>
    }

    /**
     * How long, in milliseconds, the collection/global hook handlers reuse the
     * list of collection-hook and global-hook triggers before reloading it.
     * Creating, updating or deleting a trigger through this Payload instance
     * clears the cache immediately; the TTL only bounds how long changes made
     * by another process (another server instance, a direct database write)
     * take to be picked up. Set to `0` to query on every hook call.
     *
     * Defaults to 60000 (one minute).
     */
    triggerCacheTTL?: number

    /**
     * Settings of the built-in HTTP request step (`http-request-step`).
     */
    httpStep?: {
      /**
       * Which internal addresses the step may send requests to. By default
       * it refuses every address that is not on the public internet:
       * loopback (`127.0.0.0/8`, `::1`), private ranges (`10.0.0.0/8`,
       * `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`), link-local
       * (`169.254.0.0/16`, which holds the cloud metadata service, and
       * `fe80::/10`), the unspecified address and other reserved ranges, in
       * IPv4, IPv6 and the IPv6 forms that carry an IPv4 address. The check
       * is made on the address the connection goes to, for the URL and for
       * every redirect, so a public name that resolves or redirects to an
       * internal address is refused too.
       *
       * - a list: entries are IP addresses (`'127.0.0.1'`), CIDR ranges
       *   (`'10.20.0.0/16'`) or host names (`'billing.internal'`). A listed
       *   host name is allowed whatever it resolves to.
       * - `true`: no address is refused.
       *
       * Whoever may write workflows can make the server call everything
       * that is allowed here, so list what workflows need rather than
       * setting `true`.
       *
       * Defaults to `false` (no internal address is allowed).
       */
      allowInternalAddresses?: boolean | string[]
    }

    /**
     * Log each step's job and its result. Setting it lowers the plugin's
     * log level to `info`; a more verbose `PAYLOAD_AUTOMATION_LOG_LEVEL`
     * (`debug` or `trace`) is kept.
     */
    debug?: boolean
}