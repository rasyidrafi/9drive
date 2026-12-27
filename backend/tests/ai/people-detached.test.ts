import { test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Tx } from '../../src/modules/ai/people-repository.js'
import { deleteDetachedIdentity, searchDetachedIdentities } from '../../src/modules/ai/people/detached.js'
import { detachedDelete, detachedQuery } from '../../src/modules/ai/people/identity-contract.js'

const ownerId = 'owner'
const identityId = '11111111-1111-4111-8111-111111111111'
const revision = 3

function fixture({ indexing = true, exists = true, deleted = 1, rows = [] }: {
  indexing?: boolean; exists?: boolean; deleted?: number; rows?: unknown[]
} = {}) {
  const events: string[] = []
  const queries: { query: string; values: unknown[] }[] = []
  const deleteFilters: unknown[] = []
  const updates: unknown[] = []
  const tx = {
    user: { findFirst: async () => ({ aiPeopleState: { enabled: true, revision }, aiVectorPolicy: { face: indexing } }) },
    $queryRaw: async (head: TemplateStringsArray, ...values: unknown[]) => {
      const query = head.join('?')
      if (query.includes('WITH detached AS')) queries.push({ query, values })
      return rows
    },
    $executeRaw: async (head: TemplateStringsArray, ...values: unknown[]) => {
      const query = head.join('?')
      if (query.includes('DELETE FROM ai_people_operations')) {
        events.push('history')
        queries.push({ query, values })
      }
      return 1
    },
    peopleIdentity: {
      deleteMany: async (filter: unknown) => { events.push('delete'); deleteFilters.push(filter); return { count: deleted } },
      findFirst: async () => exists ? { id: identityId } : null,
    },
    aiPeopleState: { update: async (data: unknown) => { events.push('revision'); updates.push(data) } },
  } as unknown as Tx
  return { tx, events, queries, deleteFilters, updates }
}

test('detached search has explicit bounded paging and accepts names only in the body', () => {
  const base = { 'q': '', offset: 0, limit: 40 }
  assert.equal(detachedQuery.safeParse(base).success, true)
  assert.equal(detachedQuery.safeParse({ ...base, limit: 101 }).success, false)
  assert.equal(detachedQuery.safeParse({ ...base, offset: '0' }).success, false)
  assert.equal(detachedQuery.safeParse({ ...base, userId: ownerId }).success, false)
  assert.equal(detachedDelete.safeParse({ identityId }).success, false)
})

test('detached search counts all matches, excludes any live or all-trash cluster, and returns only private identity fields', async () => {
  const { tx, queries } = fixture({ rows: [{ total: 2n, id: identityId, name: null, hidden: 1 }] })
  const results = await searchDetachedIdentities(tx, { userId: ownerId, query: '', offset: 1, limit: 1 })
  assert.deepEqual(results, { revision, total: 2, items: [{ id: identityId, name: null, hidden: true }] })
  assert.match(queries[0].query, /NOT EXISTS \(SELECT 1 FROM ai_clusters c WHERE c.user_id=i.user_id AND c.identity_id=i.id\)/)
  assert.match(queries[0].query, /ORDER BY name IS NULL, name, id LIMIT \? OFFSET \?/)
  assert.doesNotMatch(queries[0].query, /JOIN files|ai_people_faces/)
  assert.equal(queries[0].values[0], ownerId)
  assert.deepEqual(queries[0].values.slice(-2), [1, 1])
})

test('detached search keeps the total after the end of a filtered page', async () => {
  const { tx } = fixture({ rows: [{ total: 2n, id: null }] })
  assert.deepEqual(await searchDetachedIdentities(tx, { userId: ownerId, query: 'Rizky%', offset: 3, limit: 2 }),
    { revision, total: 2, items: [] })
})

test('detached reads and deletes reject revoked indexing and stale revisions before accessing identities', async () => {
  const disabled = fixture({ indexing: false })
  const search = { userId: ownerId, query: '', offset: 0, limit: 1, revision }
  const request = { userId: ownerId, identityId, revision }
  await assert.rejects(searchDetachedIdentities(disabled.tx, search), { code: 'PEOPLE_DISABLED' })
  await assert.rejects(deleteDetachedIdentity(disabled.tx, request), { code: 'PEOPLE_DISABLED' })
  assert.equal(disabled.queries.length, 0)
  assert.equal(disabled.events.length, 0)
  const current = fixture()
  await assert.rejects(searchDetachedIdentities(current.tx, { ...search, revision: 2 }), { code: 'PEOPLE_CONFLICT' })
  await assert.rejects(deleteDetachedIdentity(current.tx, { ...request, revision: 2 }), { code: 'PEOPLE_CONFLICT' })
  assert.equal(current.queries.length, 0)
  assert.equal(current.events.length, 0)
})

test('permanent deletion verifies detachment in the delete and clears both link and identity inverses before advancing revision', async () => {
  const { tx, events, deleteFilters, queries, updates } = fixture()
  assert.deepEqual(await deleteDetachedIdentity(tx, { userId: ownerId, identityId, revision }), { revision: revision + 1 })
  assert.deepEqual(deleteFilters, [{ where: { userId: ownerId, id: identityId, clusters: { none: {} } } }])
  assert.deepEqual(events, ['delete', 'history', 'revision'])
  assert.deepEqual(queries[0].values, [ownerId, identityId])
  assert.match(queries[0].query, /\$\.before\.people\.\*\.identityId/)
  assert.match(queries[0].query, /\$\.after\.people\.\*\.identityId/)
  assert.match(queries[0].query, /\$\.identities\[\*\]\.before\.id/)
  assert.match(queries[0].query, /\$\.identities\[\*\]\.after\.id/)
  assert.deepEqual(updates, [{ where: { userId: ownerId }, data: { revision: { increment: 1 } } }])
})

test('a linked identity conflicts and an absent or foreign identity is not found', async () => {
  const linked = fixture({ deleted: 0 })
  const foreign = fixture({ deleted: 0, exists: false })
  const request = { userId: ownerId, identityId, revision }
  await assert.rejects(deleteDetachedIdentity(linked.tx, request), { code: 'PEOPLE_CONFLICT' })
  await assert.rejects(deleteDetachedIdentity(foreign.tx, request), { code: 'PEOPLE_NOT_FOUND' })
  assert.deepEqual(linked.events, ['delete'])
  assert.deepEqual(foreign.events, [])
})
