import { test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Tx } from '../../src/modules/ai/people-repository.js'
import { applyAction } from '../../src/modules/ai/people/actions.js'
import type { PeopleConfig } from '../../src/modules/ai/people/config.js'
import { operationEntry, undoOperation } from '../../src/modules/ai/people/history.js'
import { assertNoHiddenReveal, changeLink, type Identity } from '../../src/modules/ai/people/identity.js'
import { peopleAction, peopleQuery, scopeAction } from '../../src/modules/ai/people/identity-contract.js'
import { changePeopleScope } from '../../src/modules/ai/people/identity-scopes.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'

const a = '11111111-1111-4111-8111-111111111111'
const b = '22222222-2222-4222-8222-222222222222'
const p = '33333333-3333-4333-8333-333333333333'
const q = '44444444-4444-4444-8444-444444444444'
const profile = 'a'.repeat(64)
const first = '1'.repeat(64)
const second = '2'.repeat(64)
const identity: Identity = { id: p, name: 'Rizky', hidden: false, coverId: null }

function member(id: string, personId: string): Face {
  return { id, personId, space: profile, resultId: id, fileId: id, slot: 0, confirmed: true,
    rejected: [], suggestion: null, skipped: false }
}

function localBook(): Book {
  return { people: {
    [a]: { id: a, identityId: p, name: 'Rizky', hidden: false, coverId: null },
    [b]: { id: b, identityId: null, name: null, hidden: false, coverId: null },
  }, faces: { [first]: member(first, a), [second]: member(second, b) } }
}

test('link and unlink change metadata only; inverse restores the link without changing local evidence', () => {
  const book = localBook()
  const linked = changeLink(book, { clusterId: b, identity })
  assert.equal(linked.people[b].identityId, p)
  assert.deepEqual(linked.faces, book.faces)
  const after = changeLink(linked, { clusterId: b, identity: null })
  assert.deepEqual(after, book)
  const entry = operationEntry(linked, { after })
  assert.deepEqual(undoOperation(after, { active: new Set([first, second]), entry }), linked)
  const edited = changeLink(after, { clusterId: b, identity: { ...identity, id: q } })
  assert.throws(() => undoOperation(edited, { active: new Set([first, second]), entry }), /later edit changed this identity link/)
})

test('link rejects replacing a linked identity, explicit vetoes, local rejections and co-visible faces', () => {
  const book = localBook()
  assert.throws(() => changeLink(book, { clusterId: a, identity: { ...identity, id: q } }), /Unlink/)
  book.people[b].separated = [a]
  assert.throws(() => changeLink(book, { clusterId: b, identity }), /separation or rejection/)
  delete book.people[b].separated
  book.faces[second].rejected = [a]
  assert.throws(() => changeLink(book, { clusterId: b, identity }), /separation or rejection/)
  book.faces[second].rejected = []
  book.faces[second].fileId = book.faces[first].fileId
  assert.throws(() => changeLink(book, { clusterId: b, identity }), /co-visible/)
})

test('a detached identity can be used by ID, but a hidden one cannot be linked', () => {
  const book = localBook()
  const detached = { ...identity, id: q }
  const linked = changeLink(book, { clusterId: b, identity: detached })
  assert.equal(linked.people[b].identityId, q)
  assert.throws(() => changeLink(book, { clusterId: b, identity: { ...detached, hidden: true } }), /Unhide/)
})

test('hidden faces require a visibility decision before unlink or reassignment', () => {
  const book = localBook()
  book.people[a].hidden = true
  assert.throws(() => changeLink(book, { clusterId: a, identity: null }), /confirmation/)
  const after = changeLink(book, { clusterId: a, identity: null, revealHidden: true })
  assert.equal(after.people[a].hidden, false)
  const moved = applyAction(book, { action: { type: 'move', ids: [first], personId: b }, active: new Set([first, second]) })
  assert.throws(() => assertNoHiddenReveal({ before: book, after: moved }), /Unhide/)
  const rejected = applyAction(book, { action: { type: 'reject', ids: [first], personId: a }, active: new Set([first, second]) })
  assert.throws(() => assertNoHiddenReveal({ before: book, after: rejected }), /Unhide/)
  const unassigned = applyAction(book, { action: { type: 'unassign', ids: [first] }, active: new Set([first, second]) })
  assert.doesNotThrow(() => assertNoHiddenReveal({ before: book, after: unassigned, allowDetach: true }))
})

test('manual merge never merges two linked identities, even with the same name', () => {
  const book = localBook()
  book.people[b] = { ...book.people[b], identityId: q, name: 'Rizky' }
  const merge = { type: 'merge', personId: a, sourceId: b } as const
  assert.throws(() => applyAction(book, { action: merge, active: new Set([first, second]) }), /Unlink one/)
})

test('People contract requires explicit reset and retry scope and server-derived action scope', () => {
  assert.equal(scopeAction.safeParse({ revision: 1 }).success, false)
  assert.equal(scopeAction.safeParse({ revision: 1, scope: 'all', profileId: profile }).success, false)
  assert.equal(scopeAction.safeParse({ revision: 1, scope: 'profile', profileId: profile }).success, true)
  assert.equal(peopleAction.safeParse({ type: 'link', clusterId: a, identityId: p }).success, true)
  assert.equal(peopleAction.safeParse({ type: 'link', clusterId: a, identityId: p, profileId: profile }).success, false)
  assert.equal(peopleQuery.safeParse({ mode: 'byProfile' }).success, false)
})

function resetFixture() {
  const calls = new Map<string, unknown>()
  const writes: { query: string; args: unknown[] }[] = []
  const mock = (key: string) => async (arg: unknown) => { calls.set(key, arg) }
  const tx = {
    $executeRaw: async (sql: TemplateStringsArray, ...args: unknown[]) => { writes.push({ query: sql.join('?'), args }) },
    $queryRaw: async () => [],
    user: { findFirst: async () => ({ aiVectorPolicy: { face: true }, aiPeopleState: { enabled: true, revision: 3 } }) },
    aiOwnerProfile: { findFirst: async () => ({ profileId: profile }) },
    aiPeopleScope: { updateMany: mock('disable'), createMany: mock('keepScope'), deleteMany: mock('deleteScopes') },
    aiPeopleSource: { deleteMany: mock('sources') }, aiCluster: { deleteMany: mock('clusters') },
    aiPeopleOperation: { deleteMany: mock('history') }, peopleIdentity: { deleteMany: mock('identities') },
    aiPeopleState: { update: mock('owner') },
  } as unknown as Tx
  return { tx, config: {} as PeopleConfig, calls, writes }
}

test('a profile reset disables and clears only that scope and keeps shared identities', async () => {
  const { tx, config, calls, writes } = resetFixture()
  const where = { userId: 'owner', profileId: profile }
  await changePeopleScope(tx, { userId: where.userId, config, kind: 'reset',
    selection: { scope: 'profile', revision: 3, profileId: profile } })
  assert.deepEqual(calls.get('disable'), { where, data: { enabled: false, workKey: null, cursor: null, failed: false, lastSyncAt: null } })
  assert.deepEqual(calls.get('sources'), { where })
  assert.deepEqual(calls.get('clusters'), { where })
  assert.equal(calls.has('identities'), false)
  assert.equal(calls.has('history'), false)
  assert.ok(writes.some(({ query, args }) => query.includes('$.profileIds') && args.includes(profile)))
  assert.deepEqual(calls.get('owner'), { where: { userId: 'owner' }, data: { revision: { increment: 1 } } })
})

test('an all reset disables the owner and removes empty identities and all People history', async () => {
  const { tx, config, calls } = resetFixture()
  await changePeopleScope(tx, { userId: 'owner', config, kind: 'reset', selection: { scope: 'all', revision: 3 } })
  assert.deepEqual(calls.get('identities'), { where: { userId: 'owner' } })
  assert.deepEqual(calls.get('history'), { where: { userId: 'owner' } })
  assert.deepEqual(calls.get('owner'), { where: { userId: 'owner' }, data: { revision: { increment: 1 }, enabled: false } })
})
