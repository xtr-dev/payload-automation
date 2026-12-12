import type { Block, Field, Payload, SanitizedConfig } from 'payload'

import type { FieldPolicyRule, WorkflowsPluginConfig } from '../plugin/config-types.js'

/**
 * Decides which fields of a document workflows may see (the `fieldPolicy`
 * plugin option and its older form `redactFields`).
 *
 * A hook or a document step hands the plugin documents as the Local API
 * reads them, with every field, including ones the collection hides from its
 * own readers. Stored as they are, such fields become readable by everyone
 * who may read `workflow-runs`, and an expression can copy them anywhere.
 *
 * A rule belongs to a collection (or global), and applies to a document of
 * that collection wherever it appears: as the trigger's document, as a step's
 * output, or populated into another document through a relationship, upload
 * or join field. To find those nested documents the policy is compiled
 * against the Payload config into one plan per collection; a relationship in
 * a plan names its target collection, so plans may refer to each other in a
 * circle (A relates to B, B to A) without the compilation ever looping.
 *
 * Nothing here changes the object it is given: a hook's document belongs to
 * the operation that fired it. The functions return copies.
 */

/**
 * Field paths as a tree: `true` marks a listed field, a nested tree a
 * container (group, array, blocks, tab) with listed fields below it.
 */
type PathTree = { [key: string]: PathTree | true }

export type EntityKind = 'collection' | 'global'

/**
 * Maps an original object to its cleaned copy. Lets the executor recognise a
 * document (or a part of one) that an expression such as `{{trigger.doc}}`
 * copied into a step input, and swap in the copy. It also ends the walk on a
 * value that contains itself.
 */
export type PolicyCopies = WeakMap<object, unknown>

/** The rule of one collection or global, as the host configured it. */
type EntityRule = { mode: 'allow' | 'deny'; paths: string[] }

/** The plugin options that make up the policy, after validation. */
export interface NormalizedFieldPolicy {
  collections: Map<string, EntityRule>
  globals: Map<string, EntityRule>
  hiddenFields: boolean
  hideFromExpressions: boolean
  /**
   * Collections whose documents are only visible one by one (see
   * {@link RowVisibility}). Never set from the plugin options; used for the
   * policy compiled for a run that acts as a user, where a collection's read
   * access can be a query constraint. Their plans are kept even when no
   * field is removed, so the walk reaches their documents.
   */
  rowChecked?: Set<string>
}

/**
 * Per-document visibility, for collections where a rule per field is not
 * enough because only some documents may be seen at all. Passed to
 * `applyTriggerPolicy` in one of two ways:
 * - with `found`: nothing is hidden; the id of every document of
 *   `collections` that the walk meets is recorded per collection (keyed by
 *   the id as a string), so the caller can look them up;
 * - with `visible`: a document of `collections` whose `<slug>:<id>` is not
 *   in the set keeps only its `id`. A document without an id cannot have
 *   been looked up and is hidden too.
 */
export interface RowVisibility {
  collections: ReadonlySet<string>
  found?: Map<string, Map<string, number | string>>
  visible?: ReadonlySet<string>
}

/**
 * Which rules a set of plans applies.
 * - `stored`: every rule. Used for everything that is stored or leaves the
 *   executor: run records, step inputs copied from documents, step outputs.
 * - `live`: the rules that also hold for the expression context of a hook
 *   trigger. An allowlist always does; a denylist only with
 *   `hideFromExpressions`, so by default a step can still be handed a denied
 *   field by naming it.
 */
export type PolicyScope = 'live' | 'stored'

type StructuralRule = { allow?: PathTree; deny?: PathTree }

type ValuePlan =
  | { byType: Map<string, ObjectPlan>; fallback?: ObjectPlan; localized: boolean; type: 'blocks' }
  | { collection: string | string[]; type: 'join' }
  | { localized: boolean; own?: StructuralRule; relationTo: string | string[]; type: 'relation' }
  | { localized: boolean; plan: ObjectPlan; type: 'object' }
  | { localized: boolean; type: 'richText' }
  | { rule: StructuralRule; type: 'structural' }
  | { type: 'keep' }

type KeyPlan = 'drop' | ValuePlan

/**
 * What to do with the keys of one object (a document, a group, an array row,
 * a block). Keys without an entry are kept as they are when `keepUnknown`,
 * and dropped otherwise (an allowlist), except those in `alwaysKeep`.
 */
interface ObjectPlan {
  alwaysKeep: ReadonlySet<string>
  keepUnknown: boolean
  keys: Map<string, KeyPlan>
}

/** The compiled policy of one Payload config, for one scope. */
export interface PolicyPlans {
  /** Slugs of all collections, to recognise the collection named by a value. */
  collectionSlugs: ReadonlySet<string>
  /**
   * Plans by `collection:<slug>` / `global:<slug>`. Only holds entities whose
   * documents can lose something, themselves or in a document nested in them;
   * documents of any other entity are returned untouched without a walk.
   */
  entities: Map<string, ObjectPlan>
  /** Locale codes when localization is on, to recognise `{ en: …, nl: … }` values. */
  localeCodes?: ReadonlySet<string>
  /** Configuration mistakes found while compiling, for a warning at startup. */
  notes: string[]
}

/**
 * Keys an allowlist never removes from a document: without the id nothing
 * can refer to the document, and the timestamps are what conditions such as
 * "changed since" compare. `globalType` identifies a global. `_status` is
 * the draft/published state Payload adds to a collection with drafts; it is
 * not a field of the host's config, and a workflow that acts on publishing
 * (`trigger.doc._status = "published"`) cannot work without it.
 */
const DOCUMENT_KEEP: ReadonlySet<string> = new Set(['_status', 'createdAt', 'globalType', 'id', 'updatedAt'])

/**
 * Keys an allowlist never removes below the document: the id of an array row
 * or block, and the `blockType` that says which block a row is.
 */
const ROW_KEEP: ReadonlySet<string> = new Set(['blockType', 'id'])

const KEEP: ValuePlan = { type: 'keep' }

/**
 * Stands in a plan's targets for "a document of any collection": what a rich
 * text field can embed. No collection slug can be an empty string.
 */
const ANY_COLLECTION = ''

const entityKey = (kind: EntityKind, slug: string): string => `${kind}:${slug}`

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const isTree = (value: PathTree | true | undefined): value is PathTree =>
  value !== undefined && value !== true

const addPath = (tree: PathTree, path: string): void => {
  const segments = path.split('.').map((segment) => segment.trim()).filter(Boolean)
  let node = tree
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    const existing = node[segment]
    if (existing === true) {
      // A shorter path already covers this whole subtree.
      return
    }
    if (i === segments.length - 1) {
      node[segment] = true
      return
    }
    if (existing === undefined) {
      node[segment] = {}
    }
    node = node[segment] as PathTree
  }
}

const toTree = (paths: string[]): PathTree => {
  const tree: PathTree = {}
  for (const path of paths) {
    addPath(tree, path)
  }
  return tree
}

const describeRule = (kind: 'collections' | 'globals', slug: string): string => `${kind}.${slug}`

const readRule = (kind: 'collections' | 'globals', slug: string, rule: unknown): EntityRule => {
  const where = `fieldPolicy.${describeRule(kind, slug)}`
  if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
    throw new Error(
      `[payload-automation] ${where} must be { allow: [...] } or { deny: [...] }.`
    )
  }
  const { allow, deny } = rule as { allow?: unknown; deny?: unknown }
  if (allow !== undefined && deny !== undefined) {
    throw new Error(
      `[payload-automation] ${where} has both "allow" and "deny". A collection or global has one policy: ` +
      `"allow" lists the only fields workflows may see, "deny" lists the fields to leave out. Use one of them.`
    )
  }
  const paths = allow ?? deny
  if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')) {
    throw new Error(
      `[payload-automation] ${where} must be { allow: [...] } or { deny: [...] } with a list of field paths.`
    )
  }
  return { mode: allow !== undefined ? 'allow' : 'deny', paths: paths as string[] }
}

/**
 * Validates the policy options and combines `redactFields` with
 * `fieldPolicy` into one rule per collection and global. Returns undefined
 * when neither option asks for anything.
 *
 * `redactFields` is the older spelling of a denylist, so a slug listed there
 * and as `deny` in `fieldPolicy` simply gets both lists. A slug with an
 * allowlist cannot also have a denylist, from either option: the two say
 * opposite things about every field that is on neither list. That is a
 * mistake in the host's config, reported by throwing while the config is
 * built.
 */
export const normalizeFieldPolicy = (
  options: Pick<WorkflowsPluginConfig, 'fieldPolicy' | 'redactFields'> | undefined
): NormalizedFieldPolicy | undefined => {
  const legacy = options?.redactFields
  const current = options?.fieldPolicy
  if (!legacy && !current) {
    return undefined
  }
  const policy: NormalizedFieldPolicy = {
    collections: new Map(),
    globals: new Map(),
    hiddenFields: legacy?.hiddenFields === true || current?.hiddenFields === true,
    hideFromExpressions: legacy?.hideFromExpressions === true || current?.hideFromExpressions === true,
  }
  for (const kind of ['collections', 'globals'] as const) {
    const rules = policy[kind]
    for (const [slug, rule] of Object.entries((current?.[kind] ?? {}) as Record<string, unknown>)) {
      if (rule !== undefined) {
        rules.set(slug, readRule(kind, slug, rule))
      }
    }
    for (const [slug, paths] of Object.entries((legacy?.[kind] ?? {}) as Record<string, string[] | undefined>)) {
      if (paths === undefined) {
        continue
      }
      const existing = rules.get(slug)
      if (existing?.mode === 'allow') {
        throw new Error(
          `[payload-automation] "${slug}" has an allowlist in fieldPolicy.${describeRule(kind, slug)} and a ` +
          `denylist in redactFields.${describeRule(kind, slug)}. A collection or global has one policy; ` +
          `remove it from redactFields (an allowlist already hides every field it does not list).`
        )
      }
      rules.set(slug, { mode: 'deny', paths: [...(existing?.paths ?? []), ...paths] })
    }
  }
  return policy
}

/**
 * Paths of the fields a collection or global config marks as not for
 * readers: `hidden: true`, or any `access.read` function.
 *
 * A read access function is not called: its answer depends on who asks, and
 * a run is read by other people than the one whose request triggered it. A
 * field that restricts reading at all is therefore left out for everybody.
 *
 * Fields without a name (rows, collapsibles, unnamed tabs) only group other
 * fields in the admin panel, so their children sit at the parent's path.
 */
const collectHiddenFieldPaths = (fields: Field[], prefix: string, found: string[]): string[] => {
  for (const field of fields) {
    if (field.type === 'tabs') {
      for (const tab of field.tabs) {
        const tabPrefix = 'name' in tab && tab.name ? `${prefix}${tab.name}.` : prefix
        collectHiddenFieldPaths(tab.fields, tabPrefix, found)
      }
      continue
    }
    const name = 'name' in field && typeof field.name === 'string' ? field.name : undefined
    if (name === undefined) {
      if ('fields' in field && Array.isArray(field.fields)) {
        collectHiddenFieldPaths(field.fields, prefix, found)
      }
      continue
    }
    const restricted = ('hidden' in field && field.hidden === true) ||
      typeof (field as { access?: { read?: unknown } }).access?.read === 'function'
    if (restricted) {
      found.push(`${prefix}${name}`)
      continue
    }
    if ('fields' in field && Array.isArray(field.fields)) {
      collectHiddenFieldPaths(field.fields, `${prefix}${name}.`, found)
    }
    if (field.type === 'blocks') {
      // Every block of the field is stored as an item of the same array, so
      // the paths of all block types are merged under the field's name.
      for (const block of resolveBlocks(field, undefined)) {
        collectHiddenFieldPaths(block.fields, `${prefix}${name}.`, found)
      }
    }
  }
  return found
}

/** The blocks of a blocks field, including ones it references by slug from `config.blocks`. */
export const resolveBlocks = (
  field: { blockReferences?: unknown[]; blocks?: Block[] },
  config: SanitizedConfig | undefined
): Block[] => {
  const blocks: Block[] = [...(field.blocks ?? [])]
  for (const reference of field.blockReferences ?? []) {
    if (typeof reference === 'string') {
      const shared = (config?.blocks as Block[] | undefined)?.find((block) => block.slug === reference)
      if (shared) {
        blocks.push(shared)
      }
    } else if (reference && typeof reference === 'object') {
      blocks.push(reference as Block)
    }
  }
  return blocks
}

const isTrivial = (plan: ObjectPlan): boolean => plan.keepUnknown && plan.keys.size === 0

interface CompileContext {
  config: SanitizedConfig
  /** Dot path of the object being compiled, for messages. */
  label: string
  notes: string[]
  /** Collections the entity being compiled can hold documents of. */
  targets: Set<string>
}

/**
 * Compiles the plan for one object level: `fields` are the config's fields
 * at that level, `allow` and `deny` the parts of the rule that reach it.
 *
 * `allow` is undefined when no allowlist is in force, `true` when an
 * allowlist listed a container above as a whole (everything below is
 * visible), and a tree when only the listed keys are.
 *
 * A path that names something the config has no field for (a key inside a
 * `json` field, say) is applied to the data by key alone.
 */
const compileObject = (
  fields: Field[],
  allow: PathTree | true | undefined,
  deny: PathTree | undefined,
  alwaysKeep: ReadonlySet<string>,
  ctx: CompileContext
): ObjectPlan => {
  const plan: ObjectPlan = { alwaysKeep, keepUnknown: !isTree(allow), keys: new Map() }
  const seen = new Set<string>()

  const handleNamed = (
    name: string,
    field: { fields?: Field[]; localized?: boolean; type: string } & Record<string, unknown>
  ): void => {
    seen.add(name)
    const denied = deny?.[name]
    if (denied === true) {
      if (isTree(allow) && allow[name] !== undefined) {
        ctx.notes.push(
          `"${ctx.label}${name}" is on an allowlist, but the field is hidden or has read access control and ` +
          `hiddenFields is on, so workflows do not see it.`
        )
      }
      plan.keys.set(name, 'drop')
      return
    }
    const allowed = isTree(allow) ? allow[name] : allow
    if (isTree(allow) && allowed === undefined) {
      // Not listed: dropped with every other unlisted key.
      return
    }
    const value = compileValue(name, field, allowed, denied)
    if (value) {
      plan.keys.set(name, value)
    } else if (!plan.keepUnknown) {
      plan.keys.set(name, KEEP)
    }
  }

  const compileValue = (
    name: string,
    field: { fields?: Field[]; localized?: boolean; type: string } & Record<string, unknown>,
    allowed: PathTree | true | undefined,
    denied: PathTree | undefined
  ): undefined | ValuePlan => {
    const localized = field.localized === true
    const below: CompileContext = { ...ctx, label: `${ctx.label}${name}.` }
    const structural = (): undefined | ValuePlan =>
      isTree(allowed) || denied
        ? { type: 'structural', rule: { allow: isTree(allowed) ? allowed : undefined, deny: denied } }
        : undefined

    switch (field.type) {
      case 'array':
      case 'group':
      case 'tab': {
        const child = compileObject(field.fields ?? [], allowed, denied, ROW_KEEP, below)
        return isTrivial(child) ? undefined : { type: 'object', localized, plan: child }
      }
      case 'blocks': {
        const byType = new Map<string, ObjectPlan>()
        for (const block of resolveBlocks(field as { blocks?: Block[] }, ctx.config)) {
          const child = compileObject(block.fields, allowed, denied, ROW_KEEP, below)
          if (!isTrivial(child)) {
            byType.set(block.slug, child)
          }
        }
        // Under an allowlist a row of a block type the config does not know
        // keeps nothing but its identity.
        const fallback: ObjectPlan | undefined = isTree(allowed)
          ? { alwaysKeep: ROW_KEEP, keepUnknown: false, keys: new Map() }
          : undefined
        return byType.size > 0 || fallback ? { type: 'blocks', byType, fallback, localized } : undefined
      }
      case 'join': {
        const collection = field.collection as string | string[]
        for (const slug of Array.isArray(collection) ? collection : [collection]) {
          ctx.targets.add(slug)
        }
        return { type: 'join', collection }
      }
      case 'relationship':
      case 'upload': {
        const relationTo = field.relationTo as string | string[]
        for (const slug of Array.isArray(relationTo) ? relationTo : [relationTo]) {
          ctx.targets.add(slug)
        }
        const own = isTree(allowed) || denied
          ? { allow: isTree(allowed) ? allowed : undefined, deny: denied }
          : undefined
        return { type: 'relation', localized, own, relationTo }
      }
      case 'richText':
        // Rich text can embed documents of any collection (uploads,
        // relationships, internal links), so it is always scanned.
        ctx.targets.add(ANY_COLLECTION)
        return structural() ?? { type: 'richText', localized }
      default:
        return structural()
    }
  }

  const visit = (list: Field[]): void => {
    for (const field of list) {
      if (field.type === 'tabs') {
        for (const tab of field.tabs) {
          if ('name' in tab && typeof tab.name === 'string' && tab.name) {
            handleNamed(tab.name, { type: 'tab', fields: tab.fields, localized: (tab as { localized?: boolean }).localized })
          } else {
            visit(tab.fields)
          }
        }
        continue
      }
      const name = 'name' in field && typeof field.name === 'string' && field.name ? field.name : undefined
      if (name === undefined) {
        if ('fields' in field && Array.isArray(field.fields)) {
          visit(field.fields)
        }
        continue
      }
      handleNamed(name, field as unknown as Parameters<typeof handleNamed>[1])
    }
  }
  visit(fields)

  // Listed paths the config has no field for.
  const listed = new Set([...Object.keys(deny ?? {}), ...(isTree(allow) ? Object.keys(allow) : [])])
  for (const key of listed) {
    if (seen.has(key)) {
      continue
    }
    const denied = deny?.[key]
    if (denied === true) {
      plan.keys.set(key, 'drop')
      continue
    }
    const allowed = isTree(allow) ? allow[key] : allow
    if (isTree(allow) && allowed === undefined) {
      continue
    }
    if (isTree(allowed) || denied) {
      plan.keys.set(key, { type: 'structural', rule: { allow: isTree(allowed) ? allowed : undefined, deny: denied } })
    } else if (!plan.keepUnknown) {
      plan.keys.set(key, KEEP)
    }
  }
  return plan
}

/**
 * Removes the entries of `plan` that exist only to follow a relationship
 * into collections whose documents lose nothing. Returns whether the plan is
 * left with nothing to do.
 */
const prune = (plan: ObjectPlan, active: ReadonlySet<string>): boolean => {
  for (const [key, value] of plan.keys) {
    if (value === 'drop') {
      continue
    }
    let idle = false
    switch (value.type) {
      case 'blocks':
        for (const [slug, child] of value.byType) {
          if (prune(child, active)) {
            value.byType.delete(slug)
          }
        }
        idle = value.byType.size === 0 && !value.fallback
        break
      case 'join':
        idle = ![value.collection].flat().some((slug) => active.has(slug))
        break
      case 'object':
        idle = prune(value.plan, active)
        break
      case 'relation':
        idle = !value.own && ![value.relationTo].flat().some((slug) => active.has(slug))
        break
      case 'richText':
        idle = active.size === 0
        break
      default:
        break
    }
    if (idle) {
      if (plan.keepUnknown) {
        plan.keys.delete(key)
      } else {
        plan.keys.set(key, KEEP)
      }
    }
  }
  return isTrivial(plan)
}

/**
 * Compiles `policy` against the Payload config for one scope.
 *
 * Every collection and global gets a plan, also the ones without a rule: a
 * document of an unlisted collection can still hold a document of a listed
 * one. Afterwards the plans that cannot remove anything, directly or through
 * any chain of relationships, are discarded, which is what keeps the walk
 * off documents the policy has nothing to say about.
 */
export const compilePolicyPlans = (
  config: SanitizedConfig,
  policy: NormalizedFieldPolicy,
  scope: PolicyScope
): PolicyPlans => {
  const notes: string[] = []
  const compiled = new Map<string, { plan: ObjectPlan; targets: Set<string> }>()

  const compileEntity = (kind: EntityKind, slug: string, fields: Field[]): void => {
    const rule = (kind === 'collection' ? policy.collections : policy.globals).get(slug)
    const hidden = policy.hiddenFields ? collectHiddenFieldPaths(fields, '', []) : []
    let allow: PathTree | undefined
    let deny: PathTree | undefined
    if (rule?.mode === 'allow') {
      // An allowlist says what a workflow may see at all, so it holds in
      // every scope, and so do the hidden fields of that collection.
      allow = toTree(rule.paths)
      deny = hidden.length > 0 ? toTree(hidden) : undefined
    } else if (scope === 'stored' || policy.hideFromExpressions) {
      const paths = [...(rule?.paths ?? []), ...hidden]
      deny = paths.length > 0 ? toTree(paths) : undefined
    }
    const targets = new Set<string>()
    const plan = compileObject(fields, allow, deny, DOCUMENT_KEEP, {
      config,
      label: `${slug}.`,
      notes,
      targets,
    })
    compiled.set(entityKey(kind, slug), { plan, targets })
  }

  for (const collection of config.collections ?? []) {
    compileEntity('collection', collection.slug, collection.fields)
  }
  for (const global of config.globals ?? []) {
    compileEntity('global', global.slug, global.fields)
  }

  // A collection is active when its own rule removes something, or when it
  // can hold a document of an active collection. Repeated until nothing
  // changes, so chains and circles of relationships are covered.
  const hasOwnEffect = (plan: ObjectPlan): boolean => {
    if (!plan.keepUnknown) {
      return true
    }
    for (const value of plan.keys.values()) {
      if (value === 'drop') {
        return true
      }
      if (value.type === 'structural' || (value.type === 'relation' && value.own)) {
        return true
      }
      if (value.type === 'object' && hasOwnEffect(value.plan)) {
        return true
      }
      if (value.type === 'blocks' && (value.fallback || [...value.byType.values()].some(hasOwnEffect))) {
        return true
      }
    }
    return false
  }
  const rowChecked = (key: string): boolean =>
    key.startsWith('collection:') && policy.rowChecked?.has(key.slice('collection:'.length)) === true
  const activeCollections = new Set<string>()
  const activeKeys = new Set<string>()
  for (const [key, { plan }] of compiled) {
    if (hasOwnEffect(plan) || rowChecked(key)) {
      activeKeys.add(key)
      if (key.startsWith('collection:')) {
        activeCollections.add(key.slice('collection:'.length))
      }
    }
  }
  for (let changed = true; changed;) {
    changed = false
    for (const [key, { targets }] of compiled) {
      const reachesActive = [...targets].some((slug) =>
        slug === ANY_COLLECTION ? activeCollections.size > 0 : activeCollections.has(slug))
      if (!activeKeys.has(key) && reachesActive) {
        activeKeys.add(key)
        if (key.startsWith('collection:')) {
          activeCollections.add(key.slice('collection:'.length))
        }
        changed = true
      }
    }
  }
  const entities = new Map<string, ObjectPlan>()
  for (const [key, { plan }] of compiled) {
    if (!prune(plan, activeCollections) || rowChecked(key)) {
      entities.set(key, plan)
    }
  }

  for (const kind of ['collections', 'globals'] as const) {
    const known = new Set((kind === 'collections' ? config.collections : config.globals)?.map((entity) => entity.slug))
    for (const slug of policy[kind].keys()) {
      if (!known.has(slug)) {
        notes.push(`The field policy lists ${kind}.${slug}, which is not in the Payload config.`)
      }
    }
  }

  const localization = config.localization
  return {
    collectionSlugs: new Set((config.collections ?? []).map((collection) => collection.slug)),
    entities,
    localeCodes: localization && Array.isArray(localization.localeCodes) && localization.localeCodes.length > 0
      ? new Set(localization.localeCodes)
      : undefined,
    notes,
  }
}

// Plans only depend on the Payload config and the plugin options, so they
// are compiled once per Payload instance. Module scope is enough: a second
// copy of the plugin would merely compile the same plans again.
const plansCache = new WeakMap<Payload, { live?: PolicyPlans; stored?: PolicyPlans }>()

/**
 * The compiled policy of a Payload instance for `scope`, or undefined when
 * the host configured none or it removes nothing in that scope. Callers skip
 * all policy work on undefined.
 *
 * This is the single place the plans come from. A policy that differs per
 * run (steps reading with a chosen user's access, say) would be compiled
 * with `compilePolicyPlans` and handed to the same `apply…` functions.
 */
export const getPolicyPlans = (payload: Payload, scope: PolicyScope): PolicyPlans | undefined => {
  let cached = plansCache.get(payload)
  if (!cached) {
    cached = {}
    // Read without getPluginConfig, which throws when the options are
    // missing: a wrapped task must keep working whatever the config holds.
    const options = payload.config.custom?.pluginConfigs?.['@xtr-dev/payload-automation'] as
      | undefined
      | WorkflowsPluginConfig
    const policy = normalizeFieldPolicy(options)
    if (policy) {
      const keepIfActive = (plans: PolicyPlans): PolicyPlans | undefined =>
        plans.entities.size > 0 || plans.notes.length > 0 ? plans : undefined
      cached.stored = keepIfActive(compilePolicyPlans(payload.config, policy, 'stored'))
      cached.live = keepIfActive(compilePolicyPlans(payload.config, policy, 'live'))
    }
    plansCache.set(payload, cached)
  }
  return cached[scope]
}

interface ApplyState {
  copies: PolicyCopies
  plans: PolicyPlans
  rows?: RowVisibility
}

/** Applies a rule by key alone, to data the config describes no fields for. */
const applyStructural = (value: unknown, rule: StructuralRule, state: ApplyState): unknown => {
  if (Array.isArray(value)) {
    const known = state.copies.get(value)
    if (known !== undefined) {
      return known
    }
    const copy: unknown[] = []
    // Registered before the items are visited, so a value that contains
    // itself ends in the copy instead of in endless recursion.
    state.copies.set(value, copy)
    for (const item of value) {
      copy.push(applyStructural(item, rule, state))
    }
    return copy
  }
  if (!isPlainObject(value)) {
    return value
  }
  const known = state.copies.get(value)
  if (known !== undefined) {
    return known
  }
  const copy: Record<string, unknown> = {}
  state.copies.set(value, copy)
  for (const [key, child] of Object.entries(value)) {
    const denied = rule.deny?.[key]
    if (denied === true) {
      continue
    }
    const allowed = rule.allow ? rule.allow[key] : true
    if (allowed === undefined) {
      if (ROW_KEEP.has(key)) {
        copy[key] = child
      }
      continue
    }
    copy[key] = isTree(allowed) || denied
      ? applyStructural(child, { allow: isTree(allowed) ? allowed : undefined, deny: denied }, state)
      : child
  }
  return copy
}

/** Whether `value` is a localized field read with all locales: `{ en: …, nl: … }`. */
const isLocaleMap = (value: unknown, state: ApplyState): value is Record<string, unknown> => {
  const codes = state.plans.localeCodes
  if (!codes || !isPlainObject(value)) {
    return false
  }
  const keys = Object.keys(value)
  return keys.length > 0 && keys.every((key) => codes.has(key))
}

/**
 * Finds the documents rich text embeds. Lexical and Slate both store an
 * upload, a relationship and an internal link as an object with `relationTo`
 * and `value`, where `value` is the document once it has been populated.
 * Unlike the rest of the walk this copies only what changes, because rich
 * text is large and usually embeds nothing.
 */
const applyRichText = (value: unknown, state: ApplyState, depth = 0): unknown => {
  // Rich text nests a few levels per list or table; a value this deep is not
  // rich text, and is returned as it is rather than risking the stack.
  if (depth > 200) {
    return value
  }
  if (Array.isArray(value)) {
    let copy: undefined | unknown[]
    for (let i = 0; i < value.length; i++) {
      const cleaned = applyRichText(value[i], state, depth + 1)
      if (cleaned !== value[i]) {
        copy ??= value.slice()
        copy[i] = cleaned
      }
    }
    return copy ?? value
  }
  if (!isPlainObject(value)) {
    return value
  }
  let copy: Record<string, unknown> | undefined
  for (const [key, child] of Object.entries(value)) {
    const cleaned = key === 'value' && typeof value.relationTo === 'string' && isPlainObject(child)
      ? applyEntity(child, 'collection', value.relationTo, state)
      : applyRichText(child, state, depth + 1)
    if (cleaned !== child) {
      copy ??= { ...value }
      copy[key] = cleaned
    }
  }
  return copy ?? value
}

/**
 * Applies a relationship, upload or join value: an id (returned as it is), a
 * populated document, `{ relationTo, value }` for a field that can point at
 * several collections, or an array of any of these.
 */
const applyRelation = (
  value: unknown,
  relationTo: string | string[],
  own: StructuralRule | undefined,
  state: ApplyState
): unknown => {
  if (Array.isArray(value)) {
    const known = state.copies.get(value)
    if (known !== undefined) {
      return known
    }
    const copy: unknown[] = []
    state.copies.set(value, copy)
    for (const item of value) {
      copy.push(applyRelation(item, relationTo, own, state))
    }
    return copy
  }
  if (!isPlainObject(value)) {
    return value
  }
  const applyDocument = (document: unknown, slug: string): unknown => {
    if (!isPlainObject(document)) {
      return document
    }
    // A path the host wrote through the relationship field applies first,
    // then the rule of the document's own collection.
    const narrowed = own ? applyStructural(document, own, state) : document
    const cleaned = applyEntity(narrowed, 'collection', slug, state)
    if (cleaned !== document) {
      state.copies.set(document, cleaned)
    }
    return cleaned
  }
  if (Array.isArray(relationTo)) {
    if (typeof value.relationTo !== 'string' || !('value' in value)) {
      return value
    }
    const cleaned = applyDocument(value.value, value.relationTo)
    if (cleaned === value.value) {
      return value
    }
    const copy = { ...value, value: cleaned }
    state.copies.set(value, copy)
    return copy
  }
  return applyDocument(value, relationTo)
}

const applyValue = (value: unknown, plan: ValuePlan, state: ApplyState): unknown => {
  if (plan.type === 'keep') {
    return value
  }
  if ('localized' in plan && plan.localized && isLocaleMap(value, state)) {
    const copy: Record<string, unknown> = {}
    state.copies.set(value, copy)
    for (const [locale, localeValue] of Object.entries(value)) {
      copy[locale] = applyValue(localeValue, { ...plan, localized: false }, state)
    }
    return copy
  }
  switch (plan.type) {
    case 'blocks': {
      if (!Array.isArray(value)) {
        return value
      }
      const known = state.copies.get(value)
      if (known !== undefined) {
        return known
      }
      const copy: unknown[] = []
      state.copies.set(value, copy)
      for (const row of value) {
        const rowPlan = isPlainObject(row) && typeof row.blockType === 'string'
          ? plan.byType.get(row.blockType) ?? plan.fallback
          : plan.fallback
        copy.push(rowPlan ? applyObject(row, rowPlan, state) : row)
      }
      return copy
    }
    case 'join': {
      // A join field reads as `{ docs, hasNextPage }`.
      if (!isPlainObject(value) || !Array.isArray(value.docs)) {
        return value
      }
      const copy = { ...value, docs: applyRelation(value.docs, plan.collection, undefined, state) }
      state.copies.set(value, copy)
      return copy
    }
    case 'object':
      return applyObject(value, plan.plan, state)
    case 'relation':
      return applyRelation(value, plan.relationTo, plan.own, state)
    case 'richText':
      return applyRichText(value, state)
    case 'structural':
      return applyStructural(value, plan.rule, state)
  }
}

/**
 * Applies a plan to an object, or to every item of an array of them (the
 * rows of an array field, a list of documents).
 */
const applyObject = (value: unknown, plan: ObjectPlan, state: ApplyState): unknown => {
  if (Array.isArray(value)) {
    const known = state.copies.get(value)
    if (known !== undefined) {
      return known
    }
    const copy: unknown[] = []
    state.copies.set(value, copy)
    for (const item of value) {
      copy.push(applyObject(item, plan, state))
    }
    return copy
  }
  if (!isPlainObject(value)) {
    return value
  }
  const known = state.copies.get(value)
  if (known !== undefined) {
    return known
  }
  if (plan.keepUnknown) {
    const copy: Record<string, unknown> = { ...value }
    state.copies.set(value, copy)
    for (const [key, keyPlan] of plan.keys) {
      if (!(key in copy)) {
        continue
      }
      if (keyPlan === 'drop') {
        delete copy[key]
      } else {
        copy[key] = applyValue(copy[key], keyPlan, state)
      }
    }
    return copy
  }
  const copy: Record<string, unknown> = {}
  state.copies.set(value, copy)
  for (const [key, child] of Object.entries(value)) {
    const keyPlan = plan.keys.get(key)
    if (keyPlan === undefined) {
      if (plan.alwaysKeep.has(key)) {
        copy[key] = child
      }
      continue
    }
    if (keyPlan !== 'drop') {
      copy[key] = applyValue(child, keyPlan, state)
    }
  }
  return copy
}

const applyEntity = (value: unknown, kind: EntityKind, slug: string, state: ApplyState): unknown => {
  const plan = state.plans.entities.get(entityKey(kind, slug))
  if (!plan) {
    return value
  }
  const rows = state.rows
  if (kind !== 'collection' || !rows?.collections.has(slug)) {
    return applyObject(value, plan, state)
  }
  // Documents of this collection are visible one by one, so a list is
  // taken apart here instead of in applyObject.
  const applyDocument = (document: unknown): unknown => {
    if (!isPlainObject(document)) {
      return document
    }
    const id = document.id
    const hasId = typeof id === 'string' || typeof id === 'number'
    if (rows.found) {
      if (hasId) {
        let ids = rows.found.get(slug)
        if (!ids) {
          ids = new Map()
          rows.found.set(slug, ids)
        }
        ids.set(String(id), id)
      }
    } else if (!hasId || !rows.visible?.has(`${slug}:${String(id)}`)) {
      const known = state.copies.get(document)
      if (known !== undefined) {
        return known
      }
      const hidden: Record<string, unknown> = hasId ? { id } : {}
      state.copies.set(document, hidden)
      return hidden
    }
    return applyObject(document, plan, state)
  }
  if (Array.isArray(value)) {
    const known = state.copies.get(value)
    if (known !== undefined) {
      return known
    }
    const copy: unknown[] = []
    state.copies.set(value, copy)
    for (const item of value) {
      copy.push(applyDocument(item))
    }
    return copy
  }
  return applyDocument(value)
}

/**
 * Returns `value`, a document of collection or global `slug` (or an array of
 * such documents), as the policy lets workflows see it: without the fields
 * its rule removes, and with the same done to every document populated
 * inside it, to any depth. A value the policy does not touch is returned as
 * it is.
 *
 * @internal Exported for the tests; no other module imports it.
 */
export const applyDocumentPolicy = (
  plans: PolicyPlans | undefined,
  kind: EntityKind,
  slug: string,
  value: unknown,
  copies?: PolicyCopies
): unknown => {
  if (!plans) {
    return value
  }
  return applyEntity(value, kind, slug, { copies: copies ?? new WeakMap(), plans })
}

/** Keys of a hook's arguments that hold the document, or the data written to it. */
const DOCUMENT_ARGUMENT_KEYS = ['data', 'doc', 'originalDoc', 'previousDoc'] as const

/**
 * Whether an afterOperation `result` wraps documents (a page of them, a bulk
 * result, a login result) rather than being the document itself.
 */
const isResultWrapper = (result: Record<string, unknown>): boolean =>
  Array.isArray(result.docs) ||
  'totalDocs' in result ||
  (!('id' in result) && (isPlainObject(result.user) || isPlainObject(result.doc)))

/**
 * Returns the trigger context with the policy applied to every document in
 * it whose collection is known:
 * - for a collection or global hook, `doc`, `previousDoc`, `originalDoc`,
 *   `data` and `args.data`, and the `result` of an afterOperation hook: the
 *   document itself, or the documents in `result.docs`, `result.doc` and
 *   `result.user`, and afterMe's `response.user`;
 * - the acting user in `user`, `req.user` and `args.req.user`, which names
 *   its own collection.
 * The `data` of a manual, webhook or scheduled trigger belongs to no
 * collection and is returned as it is.
 */
export const applyTriggerPolicy = (
  plans: PolicyPlans | undefined,
  trigger: Record<string, unknown>,
  copies?: PolicyCopies,
  rows?: RowVisibility
): Record<string, unknown> => {
  if (!plans || plans.entities.size === 0 || trigger === null || typeof trigger !== 'object') {
    return trigger
  }
  const state: ApplyState = { copies: copies ?? new WeakMap(), plans, rows }
  let cleaned = trigger
  const set = (key: string, value: unknown): void => {
    if (value === cleaned[key]) {
      return
    }
    if (cleaned === trigger) {
      cleaned = { ...trigger }
    }
    cleaned[key] = value
  }

  // A user document carries the slug of its auth collection, which an
  // allowlist would otherwise drop although it is not a field of the user.
  const applyUser = (user: unknown, slug?: string): unknown => {
    const collection = slug ?? (isPlainObject(user) && typeof user.collection === 'string' ? user.collection : undefined)
    if (!isPlainObject(user) || collection === undefined || !plans.collectionSlugs.has(collection)) {
      return user
    }
    const result = applyEntity(user, 'collection', collection, state)
    if (result !== user && isPlainObject(result) && 'collection' in user && !('collection' in result)) {
      result.collection = user.collection
    }
    return result
  }
  const withUser = (holder: unknown, slug?: string): unknown => {
    if (!isPlainObject(holder) || !('user' in holder)) {
      return holder
    }
    const user = applyUser(holder.user, slug)
    return user === holder.user ? holder : { ...holder, user }
  }

  set('user', applyUser(trigger.user))
  set('req', withUser(trigger.req))
  if (isPlainObject(trigger.args) && 'req' in trigger.args) {
    const req = withUser(trigger.args.req)
    if (req !== trigger.args.req) {
      set('args', { ...trigger.args, req })
    }
  }

  const entity: [EntityKind, string] | undefined = typeof trigger.collection === 'string'
    ? ['collection', trigger.collection]
    : typeof trigger.global === 'string'
      ? ['global', trigger.global]
      : undefined
  if (!entity || !plans.entities.has(entityKey(...entity))) {
    return cleaned
  }
  const applyDoc = (value: unknown): unknown => applyEntity(value, entity[0], entity[1], state)

  for (const key of DOCUMENT_ARGUMENT_KEYS) {
    if (key in trigger) {
      set(key, applyDoc(trigger[key]))
    }
  }
  const args = cleaned.args
  if (isPlainObject(args) && 'data' in args) {
    set('args', { ...args, data: applyDoc(args.data) })
  }
  if (entity[0] === 'collection') {
    set('response', withUser(trigger.response, entity[1]))
  }
  const result = trigger.result
  if (isPlainObject(result)) {
    let wrapped: unknown
    if (isResultWrapper(result)) {
      const copy: Record<string, unknown> = { ...result }
      for (const key of ['doc', 'docs', 'user'] as const) {
        if (key in copy) {
          copy[key] = applyDoc(copy[key])
        }
      }
      wrapped = copy
    } else {
      wrapped = applyDoc(result)
    }
    state.copies.set(result, wrapped)
    set('result', wrapped)
  }
  return cleaned
}

/**
 * Applies the policy to the documents in a step's output.
 *
 * A step's output has no fixed shape, so this follows the convention of the
 * built-in document steps: the step's input names the collection as
 * `collectionSlug`, and the output holds the document(s) under `doc` and
 * `docs`. Documents populated inside them are covered by their own
 * collection's rule.
 */
export const applyStepOutputPolicy = <T>(plans: PolicyPlans | undefined, input: unknown, output: T): T => {
  if (!plans || !isPlainObject(input) || typeof input.collectionSlug !== 'string' || !isPlainObject(output)) {
    return output
  }
  if (!plans.entities.has(entityKey('collection', input.collectionSlug))) {
    return output
  }
  const state: ApplyState = { copies: new WeakMap(), plans }
  const cleaned: Record<string, unknown> = { ...output }
  for (const key of ['doc', 'docs']) {
    if (key in cleaned) {
      cleaned[key] = applyEntity(cleaned[key], 'collection', input.collectionSlug, state)
    }
  }
  return cleaned as T
}

/**
 * For custom steps and other host code: returns `value`, a document (or an
 * array of documents) of the given collection or global, the way the plugin
 * hands documents to workflows under the configured field policy. The plugin
 * cannot know which collection a custom step's output belongs to, so a step
 * that returns documents calls this on them itself.
 *
 * @example
 * ```typescript
 * const { docs } = await req.payload.find({ collection: 'orders', req })
 * return { output: { orders: applyFieldPolicy(req.payload, { collection: 'orders' }, docs) }, state: 'succeeded' }
 * ```
 */
export const applyFieldPolicy = <T>(
  payload: Payload,
  entity: { collection: string } | { global: string },
  value: T
): T =>
  ('collection' in entity
    ? applyDocumentPolicy(getPolicyPlans(payload, 'stored'), 'collection', entity.collection, value)
    : applyDocumentPolicy(getPolicyPlans(payload, 'stored'), 'global', entity.global, value)) as T

/** A field the policy removes, as found by {@link findRemovedField}. */
export interface RemovedField {
  /** Path of the field inside its document, e.g. `payment.token`. */
  field: string
  kind: EntityKind
  /** Whether the document's collection has an allowlist the field is not on. */
  notAllowed: boolean
  slug: string
}

/**
 * Follows `segments`, a property path into a document of collection or
 * global `slug`, through the plans, and reports the first field on it that
 * the policy removes. Used to warn about an expression that reads such a
 * field; it looks at the plans only, never at data.
 *
 * The path is followed through groups, arrays, blocks, joins (`docs`) and
 * relationships to one collection. It stops, reporting nothing, where the
 * plans cannot tell what comes next: at a relationship that can point at
 * several collections, and inside rich text.
 */
export const findRemovedField = (
  plans: PolicyPlans | undefined,
  kind: EntityKind,
  slug: string,
  segments: string[]
): RemovedField | undefined =>
  plans
    ? followPath(plans, plans.entities.get(entityKey(kind, slug)), { kind, slug }, [], segments)
    : undefined

/**
 * {@link findRemovedField} from any point on the way: `plan` is the plan of
 * the object the remaining `segments` are read from, `entity` the document
 * that object is part of and `prefix` its path inside that document.
 */
const followPath = (
  plans: PolicyPlans,
  plan: ObjectPlan | undefined,
  startEntity: { kind: EntityKind; slug: string },
  prefix: string[],
  segments: string[]
): RemovedField | undefined => {
  let entity = startEntity
  let fieldPath = [...prefix]
  let current = plan
  let structural: StructuralRule | undefined
  const removed = (notAllowed: boolean): RemovedField =>
    ({ ...entity, field: fieldPath.join('.'), notAllowed })

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    fieldPath.push(segment)
    if (structural) {
      const denied = structural.deny?.[segment]
      if (denied === true) {
        return removed(false)
      }
      const allowed = structural.allow ? structural.allow[segment] : true
      if (allowed === undefined) {
        return ROW_KEEP.has(segment) ? undefined : removed(true)
      }
      if (!isTree(allowed) && !denied) {
        return undefined
      }
      structural = { allow: isTree(allowed) ? allowed : undefined, deny: denied }
      continue
    }
    if (!current) {
      return undefined
    }
    const keyPlan = current.keys.get(segment)
    if (keyPlan === 'drop') {
      return removed(false)
    }
    if (keyPlan === undefined) {
      return current.keepUnknown || current.alwaysKeep.has(segment) ? undefined : removed(true)
    }
    switch (keyPlan.type) {
      case 'blocks': {
        // Which block a row is depends on the data, so the rest of the path
        // is tried against every block type.
        const rest = segments.slice(i + 1)
        for (const blockPlan of keyPlan.byType.values()) {
          const found = followPath(plans, blockPlan, entity, fieldPath, rest)
          if (found) {
            return found
          }
        }
        return undefined
      }
      case 'join':
      case 'relation': {
        const target = keyPlan.type === 'join' ? keyPlan.collection : keyPlan.relationTo
        if (Array.isArray(target)) {
          return undefined
        }
        if (keyPlan.type === 'join') {
          if (segments[i + 1] !== 'docs') {
            return undefined
          }
          i++
        }
        entity = { kind: 'collection', slug: target }
        fieldPath = []
        current = plans.entities.get(entityKey('collection', target))
        break
      }
      case 'object':
        current = keyPlan.plan
        break
      case 'structural':
        structural = keyPlan.rule
        current = undefined
        break
      default:
        return undefined
    }
  }
  return undefined
}
