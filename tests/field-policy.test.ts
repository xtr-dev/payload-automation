import type { SanitizedConfig } from 'payload'

import { describe, expect, it } from 'vitest'

import type { WorkflowsPluginConfig } from '../src/plugin/config-types.js'

import {
  applyDocumentPolicy,
  applyStepOutputPolicy,
  applyTriggerPolicy,
  compilePolicyPlans,
  findRemovedField,
  normalizeFieldPolicy,
  type PolicyScope,
} from '../src/core/field-policy.js'
import { collectExpressions, extractPaths, findRemovedPaths } from '../src/core/policy-warnings.js'

type Options = Pick<WorkflowsPluginConfig, 'fieldPolicy' | 'redactFields'>

/**
 * A shop-like config that has every way one document can hold another:
 * single, hasMany and polymorphic relationships, an upload, a join, and
 * relationships inside a group, array rows, blocks, a named tab, a localized
 * field and rich text. `orders` and `customers` point at each other.
 */
const config = {
  collections: [
    {
      slug: 'orders',
      fields: [
        { name: 'number', type: 'text' },
        { name: 'accessToken', type: 'text', access: { read: () => false } },
        { name: 'internalNote', type: 'text', hidden: true },
        { name: 'customer', type: 'relationship', relationTo: 'customers' },
        { name: 'payment', type: 'group', fields: [{ name: 'method', type: 'text' }, { name: 'token', type: 'text' }] },
        { name: 'items', type: 'array', fields: [{ name: 'sku', type: 'text' }, { name: 'secret', type: 'text' }] },
        { name: 'meta', type: 'json' },
      ],
    },
    {
      slug: 'customers',
      fields: [
        { name: 'name', type: 'text' },
        { name: 'vatNumber', type: 'text' },
        { name: 'lastOrder', type: 'relationship', relationTo: 'orders' },
        { name: 'orders', type: 'join', collection: 'orders', on: 'customer' },
      ],
    },
    {
      slug: 'payments',
      fields: [
        { name: 'amount', type: 'number' },
        { name: 'order', type: 'relationship', relationTo: 'orders' },
        { name: 'related', type: 'relationship', hasMany: true, relationTo: 'orders' },
        { name: 'subject', type: 'relationship', relationTo: ['orders', 'customers'] },
        { name: 'subjects', type: 'relationship', hasMany: true, relationTo: ['orders', 'customers'] },
        { name: 'receipt', type: 'upload', relationTo: 'media' },
        { name: 'details', type: 'group', fields: [{ name: 'order', type: 'relationship', relationTo: 'orders' }] },
        { name: 'lines', type: 'array', fields: [{ name: 'order', type: 'relationship', relationTo: 'orders' }] },
        {
          name: 'layout',
          type: 'blocks',
          blocks: [
            { slug: 'orderBlock', fields: [{ name: 'order', type: 'relationship', relationTo: 'orders' }] },
            { slug: 'textBlock', fields: [{ name: 'order', type: 'text' }] },
          ],
        },
        {
          type: 'tabs',
          tabs: [
            { name: 'audit', fields: [{ name: 'order', type: 'relationship', relationTo: 'orders' }] },
            { label: 'Plain', fields: [{ name: 'inPlainTab', type: 'relationship', relationTo: 'orders' }] },
          ],
        },
        { name: 'localizedOrder', type: 'relationship', localized: true, relationTo: 'orders' },
        { name: 'notes', type: 'richText' },
      ],
    },
    {
      slug: 'media',
      fields: [
        { name: 'filename', type: 'text' },
        { name: 'signedUrl', type: 'text' },
        { name: 'owner', type: 'relationship', relationTo: 'customers' },
      ],
    },
    { slug: 'posts', fields: [{ name: 'title', type: 'text' }] },
    { slug: 'users', fields: [{ name: 'email', type: 'text' }, { name: 'phone', type: 'text' }] },
  ],
  globals: [{ slug: 'settings', fields: [{ name: 'apiSecret', type: 'text' }, { name: 'siteName', type: 'text' }] }],
  localization: { localeCodes: ['en', 'nl'] },
} as unknown as SanitizedConfig

const plansFor = (options: Options, scope: PolicyScope = 'stored') =>
  compilePolicyPlans(config, normalizeFieldPolicy(options)!, scope)

const order = (extra: Record<string, unknown> = {}) => ({
  id: 1,
  number: 'ORD-1',
  accessToken: 'tok',
  createdAt: 'c',
  internalNote: 'note',
  items: [{ id: 'r1', secret: 's1', sku: 'A' }],
  payment: { method: 'card', token: 'ptok' },
  updatedAt: 'u',
  ...extra,
})

const denyToken: Options = { redactFields: { collections: { orders: ['accessToken'] } } }
const allowOrders: Options = {
  fieldPolicy: { collections: { orders: { allow: ['number', 'payment.method', 'items.sku', 'customer'] } } },
}

describe('normalizeFieldPolicy', () => {
  it('returns nothing when no policy is configured', () => {
    expect(normalizeFieldPolicy({})).toBeUndefined()
    expect(normalizeFieldPolicy(undefined)).toBeUndefined()
  })

  it('reads redactFields as denylists and merges them with the denylists of fieldPolicy', () => {
    const policy = normalizeFieldPolicy({
      fieldPolicy: { collections: { orders: { deny: ['payment.token'] } }, hideFromExpressions: true },
      redactFields: { collections: { orders: ['accessToken'] }, globals: { settings: ['apiSecret'] }, hiddenFields: true },
    })!

    expect(policy.collections.get('orders')).toEqual({ mode: 'deny', paths: ['payment.token', 'accessToken'] })
    expect(policy.globals.get('settings')).toEqual({ mode: 'deny', paths: ['apiSecret'] })
    expect(policy.hiddenFields).toBe(true)
    expect(policy.hideFromExpressions).toBe(true)
  })

  it('rejects a rule that is both an allowlist and a denylist', () => {
    expect(() =>
      normalizeFieldPolicy({
        fieldPolicy: { collections: { orders: { allow: ['number'], deny: ['accessToken'] } as never } },
      })
    ).toThrow(/fieldPolicy\.collections\.orders has both "allow" and "deny"/)
  })

  it('rejects an allowlist for a slug that redactFields also lists', () => {
    expect(() =>
      normalizeFieldPolicy({
        fieldPolicy: { globals: { settings: { allow: ['siteName'] } } },
        redactFields: { globals: { settings: ['apiSecret'] } },
      })
    ).toThrow(/"settings" has an allowlist in fieldPolicy\.globals\.settings and a denylist in redactFields\.globals\.settings/)
  })

  it('rejects a rule that is not an allowlist or a denylist', () => {
    expect(() => normalizeFieldPolicy({ fieldPolicy: { collections: { orders: ['number'] as never } } })).toThrow(
      /must be \{ allow: \[\.\.\.\] \} or \{ deny: \[\.\.\.\] \}/
    )
    expect(() => normalizeFieldPolicy({ fieldPolicy: { collections: { orders: { allow: 'number' } as never } } })).toThrow(
      /list of field paths/
    )
  })
})

describe('a denylist', () => {
  it('removes nested fields and the fields of every array row without changing the original', () => {
    const plans = plansFor({ redactFields: { collections: { orders: ['accessToken', 'payment.token', 'items.secret', 'meta.secret'] } } })
    const original = order({ meta: { keep: 1, secret: 'm' } })
    const snapshot = JSON.parse(JSON.stringify(original))

    const cleaned = applyDocumentPolicy(plans, 'collection', 'orders', original)

    expect(cleaned).toEqual({
      id: 1,
      number: 'ORD-1',
      createdAt: 'c',
      internalNote: 'note',
      items: [{ id: 'r1', sku: 'A' }],
      meta: { keep: 1 },
      payment: { method: 'card' },
      updatedAt: 'u',
    })
    expect(original).toEqual(snapshot)
  })

  it('passes ids, null and class instances through, and leaves other collections alone', () => {
    const plans = plansFor(denyToken)
    const date = new Date()
    const post = { id: 1, accessToken: 'not a secret here' }

    expect(applyDocumentPolicy(plans, 'collection', 'orders', null)).toBeNull()
    expect(applyDocumentPolicy(plans, 'collection', 'orders', 7)).toBe(7)
    expect(applyDocumentPolicy(plans, 'collection', 'orders', date)).toBe(date)
    expect(applyDocumentPolicy(plans, 'collection', 'posts', post)).toBe(post)
  })

  it('with hiddenFields, removes what the config hides, in every collection', () => {
    const plans = plansFor({ redactFields: { hiddenFields: true } })

    expect(applyDocumentPolicy(plans, 'collection', 'orders', order())).not.toHaveProperty('accessToken')
    expect(applyDocumentPolicy(plans, 'collection', 'orders', order())).not.toHaveProperty('internalNote')
    // Reached through a relationship of a collection that hides nothing itself.
    const payment = applyDocumentPolicy(plans, 'collection', 'payments', { id: 9, order: order() }) as any
    expect(payment.order).toMatchObject({ number: 'ORD-1', payment: { token: 'ptok' } })
    expect(payment.order).not.toHaveProperty('accessToken')
    expect(payment.order).not.toHaveProperty('internalNote')
  })

  it('applies in the live scope only with hideFromExpressions', () => {
    expect(plansFor(denyToken, 'live').entities.size).toBe(0)
    const live = plansFor({ redactFields: { ...denyToken.redactFields, hideFromExpressions: true } }, 'live')
    expect(applyDocumentPolicy(live, 'collection', 'orders', order())).not.toHaveProperty('accessToken')
  })

  it('keeps globals and collections with the same slug apart', () => {
    const plans = plansFor({ redactFields: { globals: { settings: ['apiSecret'] } } })

    expect(applyDocumentPolicy(plans, 'global', 'settings', { apiSecret: 's', siteName: 'x' })).toEqual({ siteName: 'x' })
    expect(applyDocumentPolicy(plans, 'collection', 'settings', { apiSecret: 's' })).toEqual({ apiSecret: 's' })
  })
})

describe('documents reached through another document', () => {
  const plans = plansFor(denyToken)
  const clean = (payment: Record<string, unknown>) =>
    applyDocumentPolicy(plans, 'collection', 'payments', payment) as Record<string, any>
  const expectClean = (value: unknown) => {
    expect(JSON.stringify(value)).not.toContain('"accessToken"')
    expect(JSON.stringify(value)).toContain('ORD-1')
  }

  it('follows a relationship, an array of relationships and an id that was not populated', () => {
    const payment = clean({ id: 9, order: order(), related: [order(), 5, order({ id: 2 })] })

    expectClean(payment.order)
    expectClean(payment.related)
    expect(payment.related[1]).toBe(5)
    expect(clean({ id: 9, order: 1 })).toEqual({ id: 9, order: 1 })
  })

  it('follows polymorphic relationships by the collection each value names', () => {
    const customer = { id: 3, name: 'Ada', accessToken: 'a customer field with the same name' }
    const payment = clean({
      id: 9,
      subject: { relationTo: 'orders', value: order() },
      subjects: [
        { relationTo: 'orders', value: order() },
        { relationTo: 'customers', value: customer },
        { relationTo: 'orders', value: 4 },
      ],
    })

    expectClean(payment.subject.value)
    expectClean(payment.subjects[0].value)
    // The rule is for orders; a customer keeps its own field of that name.
    expect(payment.subjects[1].value).toEqual(customer)
    expect(payment.subjects[2]).toEqual({ relationTo: 'orders', value: 4 })
  })

  it('follows relationships inside groups, array rows, blocks and tabs', () => {
    const payment = clean({
      id: 9,
      audit: { order: order() },
      details: { order: order() },
      inPlainTab: order(),
      layout: [
        { id: 'b1', blockType: 'orderBlock', order: order() },
        { id: 'b2', blockType: 'textBlock', order: 'ORD-1 is only text here' },
      ],
      lines: [{ id: 'l1', order: order() }, { id: 'l2', order: order() }],
    })

    for (const key of ['audit', 'details', 'inPlainTab', 'layout', 'lines']) {
      expectClean(payment[key])
    }
    expect(payment.layout[1].order).toBe('ORD-1 is only text here')
  })

  it('follows upload fields, and documents nested in the uploaded document', () => {
    const mediaPlans = plansFor({ redactFields: { collections: { customers: ['vatNumber'], media: ['signedUrl'] } } })
    const payment = applyDocumentPolicy(mediaPlans, 'collection', 'payments', {
      id: 9,
      receipt: { id: 5, filename: 'r.pdf', owner: { id: 3, name: 'Ada', vatNumber: 'NL1' }, signedUrl: 'https://signed' },
    }) as any

    expect(payment.receipt).toEqual({ id: 5, filename: 'r.pdf', owner: { id: 3, name: 'Ada' } })
  })

  it('follows a join field into its documents', () => {
    const customer = applyDocumentPolicy(plans, 'collection', 'customers', {
      id: 3,
      orders: { docs: [order(), order({ id: 2 })], hasNextPage: false },
    }) as any

    expectClean(customer.orders.docs)
    expect(customer.orders.hasNextPage).toBe(false)
    // An unpopulated join holds ids.
    expect(applyDocumentPolicy(plans, 'collection', 'customers', { id: 3, orders: { docs: [1, 2] } })).toEqual({
      id: 3,
      orders: { docs: [1, 2] },
    })
  })

  it('follows a localized relationship read with all locales', () => {
    const payment = clean({ id: 9, localizedOrder: { en: order(), nl: order() } })

    expectClean(payment.localizedOrder.en)
    expectClean(payment.localizedOrder.nl)
  })

  it('finds documents embedded in rich text, and copies the rich text only when it has one', () => {
    const paragraph = { type: 'paragraph', children: [{ type: 'text', text: 'hello' }] }
    const plain = { root: { children: [paragraph] } }
    const withUpload = {
      root: {
        children: [
          paragraph,
          { type: 'relationship', relationTo: 'orders', value: order() },
          { type: 'link', children: [], fields: { doc: { relationTo: 'orders', value: order() }, linkType: 'internal' } },
        ],
      },
    }

    expect(clean({ id: 9, notes: plain }).notes).toBe(plain)
    const cleaned = clean({ id: 9, notes: withUpload }).notes
    expectClean(cleaned)
    expect(cleaned.root.children[0]).toBe(paragraph)
  })

  it('follows a circle of relationships as deep as the data goes', () => {
    // orders -> customers -> orders -> customers, as population at depth 3 returns it.
    const cyclePlans = plansFor({ redactFields: { collections: { customers: ['vatNumber'], orders: ['accessToken'] } } })
    const nested = order({
      customer: {
        id: 3,
        name: 'Ada',
        lastOrder: order({ id: 2, customer: { id: 3, name: 'Ada', lastOrder: 2, vatNumber: 'NL1' } }),
        vatNumber: 'NL1',
      },
    })

    const cleaned = applyDocumentPolicy(cyclePlans, 'collection', 'orders', nested)

    expect(JSON.stringify(cleaned)).not.toContain('"accessToken"')
    expect(JSON.stringify(cleaned)).not.toContain('"vatNumber"')
    expect(cleaned).toMatchObject({ customer: { name: 'Ada', lastOrder: { customer: { name: 'Ada', lastOrder: 2 } } } })
  })

  it('ends on documents that refer to each other as objects', () => {
    const cyclePlans = plansFor({ redactFields: { collections: { customers: ['vatNumber'], orders: ['accessToken'] } } })
    const customer: Record<string, unknown> = { id: 3, name: 'Ada', vatNumber: 'NL1' }
    const first = order({ customer })
    customer.lastOrder = first

    const cleaned = applyDocumentPolicy(cyclePlans, 'collection', 'orders', first) as any

    expect(cleaned).not.toHaveProperty('accessToken')
    expect(cleaned.customer).not.toHaveProperty('vatNumber')
    // The circle is closed with the cleaned copy, not with the original.
    expect(cleaned.customer.lastOrder).toBe(cleaned)
  })

  it('does not walk documents of collections that cannot hold anything the policy removes', () => {
    const postPlans = plansFor({ redactFields: { collections: { posts: ['title'] } } })

    // payments stays in: its rich text field can embed a post.
    expect([...postPlans.entities.keys()]).toEqual(['collection:payments', 'collection:posts'])
  })
})

describe('an allowlist', () => {
  it('keeps only the listed fields, the id and the timestamps', () => {
    const cleaned = applyDocumentPolicy(plansFor(allowOrders), 'collection', 'orders', order({ addedLater: 'x', customer: 3 }))

    expect(cleaned).toEqual({
      id: 1,
      number: 'ORD-1',
      createdAt: 'c',
      customer: 3,
      items: [{ id: 'r1', sku: 'A' }],
      payment: { method: 'card' },
      updatedAt: 'u',
    })
    // Absent, not present with an empty value.
    expect(Object.keys(cleaned as object)).not.toContain('accessToken')
  })

  it('keeps the draft state of a document, in a populated document too', () => {
    const plans = plansFor(allowOrders)

    expect(applyDocumentPolicy(plans, 'collection', 'orders', order({ _status: 'draft' }))).toMatchObject({ _status: 'draft' })
    const payment = applyDocumentPolicy(plans, 'collection', 'payments', { id: 9, order: order({ _status: 'published' }) }) as any
    expect(payment.order._status).toBe('published')
    expect(payment.order).not.toHaveProperty('accessToken')
    // Reading it is not reported as a field the policy removes.
    expect(findRemovedField(plans, 'collection', 'orders', ['_status'])).toBeUndefined()
  })

  it('applies a path through a relationship in addition to the rule of the related collection', () => {
    const customer = { id: 3, name: 'Ada', createdAt: 'c', email: 'ada@example.com', vatNumber: 'NL1' }
    const through = (customers: Options['fieldPolicy']) => applyDocumentPolicy(
      plansFor({ fieldPolicy: { collections: { orders: { allow: ['number', 'customer.email'] }, ...customers?.collections } } }),
      'collection',
      'orders',
      order({ customer })
    ) as any

    // The path narrows the populated customer; its row id stays.
    expect(through(undefined).customer).toEqual({ id: 3, email: 'ada@example.com' })
    // The customers rule still removes what it lists.
    expect(through({ collections: { customers: { deny: ['email'] } } }).customer).toEqual({ id: 3 })
    expect(through({ collections: { customers: { allow: ['name'] } } }).customer).toEqual({ id: 3 })
  })

  it('holds in the live scope too', () => {
    const cleaned = applyDocumentPolicy(plansFor(allowOrders, 'live'), 'collection', 'orders', order())

    expect(cleaned).not.toHaveProperty('accessToken')
    expect(cleaned).toHaveProperty('number')
  })

  it('applies to the document wherever it is nested, and lets the nested collection rule its own documents', () => {
    const plans = plansFor({
      fieldPolicy: {
        collections: { customers: { deny: ['vatNumber'] }, orders: { allow: ['number', 'customer'] } },
      },
    })
    const payment = applyDocumentPolicy(plans, 'collection', 'payments', {
      id: 9,
      amount: 10,
      order: order({ customer: { id: 3, name: 'Ada', vatNumber: 'NL1' } }),
      subject: { relationTo: 'orders', value: order() },
    })

    expect(payment).toEqual({
      id: 9,
      amount: 10,
      order: { id: 1, number: 'ORD-1', createdAt: 'c', customer: { id: 3, name: 'Ada' }, updatedAt: 'u' },
      subject: { relationTo: 'orders', value: { id: 1, number: 'ORD-1', createdAt: 'c', updatedAt: 'u' } },
    })
  })

  it('keeps a listed container whole and the rows of blocks recognisable', () => {
    const plans = plansFor({
      fieldPolicy: { collections: { orders: { allow: ['payment'] }, payments: { allow: ['layout.order'] } } },
    })

    expect(applyDocumentPolicy(plans, 'collection', 'orders', order())).toEqual({
      id: 1,
      createdAt: 'c',
      payment: { method: 'card', token: 'ptok' },
      updatedAt: 'u',
    })
    expect(
      applyDocumentPolicy(plans, 'collection', 'payments', {
        id: 9,
        amount: 10,
        layout: [{ id: 'b1', blockName: 'x', blockType: 'textBlock', order: 'text' }],
      })
    ).toEqual({ id: 9, layout: [{ id: 'b1', blockType: 'textBlock', order: 'text' }] })
  })

  it('does not bring back a field that hiddenFields removes, and says so', () => {
    const plans = plansFor({
      fieldPolicy: { collections: { orders: { allow: ['number', 'accessToken'] } }, hiddenFields: true },
    })

    expect(applyDocumentPolicy(plans, 'collection', 'orders', order())).toEqual({
      id: 1,
      number: 'ORD-1',
      createdAt: 'c',
      updatedAt: 'u',
    })
    expect(plans.notes.join('\n')).toContain('"orders.accessToken" is on an allowlist')
  })

  it('notes a rule for a collection the config does not have', () => {
    expect(plansFor({ fieldPolicy: { collections: { ordres: { allow: [] } } } }).notes).toEqual([
      'The field policy lists collections.ordres, which is not in the Payload config.',
    ])
  })
})

describe('applyTriggerPolicy', () => {
  const plans = plansFor(denyToken)

  it('cleans every place a hook passes the document in', () => {
    const trigger = {
      args: { id: 1, data: order() },
      collection: 'orders',
      data: order(),
      doc: order(),
      originalDoc: order(),
      previousDoc: order(),
      type: 'collection',
    }

    const cleaned = applyTriggerPolicy(plans, trigger)

    expect(JSON.stringify(cleaned)).not.toContain('"accessToken"')
    expect(cleaned).toMatchObject({ args: { id: 1 }, collection: 'orders', doc: { id: 1 } })
    expect(trigger.doc.accessToken).toBe('tok')
  })

  it('cleans an afterOperation result that is the document or wraps documents', () => {
    const allow = plansFor(allowOrders)
    const single = applyTriggerPolicy(allow, { collection: 'orders', result: order() })
    const many = applyTriggerPolicy(allow, {
      collection: 'orders',
      result: { docs: [order()], hasNextPage: false, totalDocs: 1 },
    })

    expect(single.result).toMatchObject({ id: 1, number: 'ORD-1' })
    expect(single.result).not.toHaveProperty('accessToken')
    // The page around the documents is not a document and keeps its keys.
    expect(many.result).toMatchObject({ docs: [{ id: 1, number: 'ORD-1' }], hasNextPage: false, totalDocs: 1 })
    expect(JSON.stringify(many.result)).not.toContain('"accessToken"')
  })

  it('cleans a document populated into the trigger document of another collection', () => {
    const cleaned = applyTriggerPolicy(plans, { collection: 'payments', doc: { id: 9, order: order() } })

    expect((cleaned.doc as any).order).not.toHaveProperty('accessToken')
  })

  it('cleans the acting user by the collection the user document names', () => {
    const userPlans = plansFor({ fieldPolicy: { collections: { users: { allow: ['email'] } } } })
    const user = { id: 1, collection: 'users', email: 'a@b.c', phone: '555' }

    const cleaned = applyTriggerPolicy(userPlans, { type: 'manual', req: { locale: 'en', user }, user })

    expect(cleaned.user).toEqual({ id: 1, collection: 'users', email: 'a@b.c' })
    expect(cleaned.req).toEqual({ locale: 'en', user: { id: 1, collection: 'users', email: 'a@b.c' } })
  })

  it('leaves triggers without anything to clean as they are', () => {
    const other = { collection: 'posts', doc: { accessToken: 't' } }
    const manual = { type: 'manual', data: { accessToken: 't' } }

    expect(applyTriggerPolicy(plans, other)).toBe(other)
    expect(applyTriggerPolicy(plans, manual)).toBe(manual)
    expect(applyTriggerPolicy(undefined, other)).toBe(other)
  })
})

describe('applyStepOutputPolicy', () => {
  const plans = plansFor(denyToken)

  it('cleans doc and docs by the collection the input names, to any depth', () => {
    const output = applyStepOutputPolicy(plans, { collectionSlug: 'payments' }, {
      doc: { id: 9, order: order() },
      docs: [{ id: 9, order: order() }],
      totalDocs: 1,
    })

    expect(JSON.stringify(output)).not.toContain('"accessToken"')
    expect(output.totalDocs).toBe(1)
  })

  it('leaves outputs without a known collection alone', () => {
    const output = { doc: order() }

    expect(applyStepOutputPolicy(plans, {}, output)).toBe(output)
    expect(applyStepOutputPolicy(plans, { collectionSlug: 'posts' }, output)).toBe(output)
  })
})

describe('findRemovedField', () => {
  it('reports a denied field, also through relationships, arrays, joins and blocks', () => {
    const plans = plansFor({ redactFields: { collections: { orders: ['accessToken', 'payment.token', 'items.secret'] } } })
    const find = (slug: string, path: string) => findRemovedField(plans, 'collection', slug, path.split('.'))

    expect(find('orders', 'accessToken')).toEqual({ kind: 'collection', slug: 'orders', field: 'accessToken', notAllowed: false })
    expect(find('orders', 'payment.token')?.field).toBe('payment.token')
    expect(find('orders', 'items.secret')?.field).toBe('items.secret')
    expect(find('payments', 'order.accessToken')).toMatchObject({ slug: 'orders', field: 'accessToken' })
    expect(find('payments', 'lines.order.payment.token')).toMatchObject({ slug: 'orders', field: 'payment.token' })
    expect(find('payments', 'layout.order.accessToken')).toMatchObject({ slug: 'orders', field: 'accessToken' })
    expect(find('customers', 'orders.docs.accessToken')).toMatchObject({ slug: 'orders' })
    expect(find('customers', 'lastOrder.customer.lastOrder.accessToken')).toMatchObject({ slug: 'orders' })
  })

  it('reports nothing for fields that stay, and where the collection cannot be told', () => {
    const plans = plansFor(denyToken)
    const find = (slug: string, path: string) => findRemovedField(plans, 'collection', slug, path.split('.'))

    expect(find('orders', 'number')).toBeUndefined()
    expect(find('orders', 'payment.method')).toBeUndefined()
    expect(find('payments', 'order')).toBeUndefined()
    expect(find('payments', 'subject.value.accessToken')).toBeUndefined()
    expect(find('posts', 'accessToken')).toBeUndefined()
  })

  it('reports a field that is not on an allowlist', () => {
    const plans = plansFor(allowOrders)
    const find = (path: string) => findRemovedField(plans, 'collection', 'orders', path.split('.'))

    expect(find('accessToken')).toMatchObject({ field: 'accessToken', notAllowed: true })
    expect(find('payment.token')).toMatchObject({ field: 'payment.token', notAllowed: true })
    expect(find('payment.method')).toBeUndefined()
    expect(find('id')).toBeUndefined()
    expect(find('items.id')).toBeUndefined()
  })
})

describe('expression paths', () => {
  it('extracts the plain paths that start at trigger or steps', () => {
    expect(extractPaths('trigger.doc.accessToken')).toEqual([['trigger', 'doc', 'accessToken']])
    expect(extractPaths('steps.read.output.docs[0].order.accessToken')).toEqual([
      ['steps', 'read', 'output', 'docs', 'order', 'accessToken'],
    ])
    expect(extractPaths('$length(trigger.doc.payment.token) > 0 and other.path = 1')).toEqual([
      ['trigger', 'doc', 'payment', 'token'],
    ])
    expect(extractPaths('{"a": steps.`read-payment`.output.doc.id, "b": trigger.doc.items[sku = "A"].secret}')).toEqual([
      ['steps', 'read-payment', 'output', 'doc', 'id'],
      ['trigger', 'doc', 'items', 'secret'],
    ])
    expect(extractPaths('this is ( not an expression')).toEqual([])
  })

  it('collects the expressions of a step input at any depth', () => {
    expect(
      collectExpressions({
        data: { nested: ['{{ trigger.doc.id }}', 'plain'], token: '{{trigger.doc.accessToken}}' },
        literal: 'trigger.doc.accessToken',
      })
    ).toEqual([' trigger.doc.id ', 'trigger.doc.accessToken'])
  })

  it('finds the paths a policy removes, by the trigger collection and by the collection a step read', () => {
    const plans = plansFor(allowOrders)
    const warnings = findRemovedPaths(
      [
        'trigger.doc.order.accessToken',
        'trigger.doc.amount',
        'steps.read.output.doc.internalNote & steps.read.output.doc.internalNote',
        'steps.unknown.output.doc.accessToken',
        'steps.read.output.totalDocs',
      ],
      {
        outputPlans: plans,
        stepCollection: (slug) => (slug === 'read' ? 'orders' : undefined),
        triggerEntity: { kind: 'collection', slug: 'payments' },
        triggerPlans: plans,
      }
    )

    expect(warnings.map((warning) => warning.path)).toEqual([
      'trigger.doc.order.accessToken',
      'steps.read.output.doc.internalNote',
    ])
    expect(warnings[0].message).toContain('"accessToken" is not on the allowlist of collection "orders"')
  })
})
