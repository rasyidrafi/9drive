import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { digest, insertSources, inventory, save, type Tx } from '../../src/modules/ai/people-repository.js'
import type { PeopleConfig } from '../../src/modules/ai/people/config.js'
import { faceData } from '../../src/modules/ai/people/storage-rows.js'
import { lockWorkScope } from '../../src/modules/ai/people/scope-work.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'
import { faceProfileId } from './face-fixture.js'

const scope = { userId: 'owner', profileId: faceProfileId }

const face: Face = {
  id: digest('face'), resultId: 'result', fileId: 'file', slot: 0, space: scope.profileId, personId: 'person',
  confirmed: false, skipped: false, rejected: [], suggestion: null,
}
const version = new Date('2027-01-01T00:00:00.000Z')
const config = { spaces: [{ profileId: scope.profileId, collection: 'space' }] } as PeopleConfig

test('scoped People reads use the owner, profile and requested results; failed indexes are not ready', async () => {
  const tx = {
    $queryRaw: (sql: TemplateStringsArray) => {
      assert.match(sql.join(''), /e\.state='indexed'/)
      assert.match(sql.join(''), /r\.user_id=.*AND r\.profile_id=/)
      return [{ id: 'result', fileId: 'file', version,
        status: 'active', deletedAt: null, date: version, saved: version, available: 1, ready: 0 }]
    },
    aiPeopleFace: { findMany: ({ where, include }: { where: unknown; include: unknown }) => {
      assert.deepEqual(where, { ...scope, resultId: { in: ['result'] } })
      assert.deepEqual(include, { rejections: { orderBy: { clusterId: 'asc' }, select: { clusterId: true } } })
      return [{ ...faceData('owner', face), rejections: [{ clusterId: 'a' }, { clusterId: 'z' }] }]
    } },
    aiCluster: { findMany: ({ where }: { where: unknown }) => {
      assert.deepEqual(where, { ...scope, id: { in: ['person', 'a', 'z'] } })
      return [{ id: 'person', ...scope, identityId: 'identity',
        identity: { name: 'Name', hidden: false, coverId: null }, provisional: true, separated: [] }]
    } },
  } as unknown as Tx
  const data = await inventory(tx, { ...scope, config, resultIds: ['result'] })
  assert.deepEqual([...data.active], [face.id])
  assert.equal(data.indexed.size, 0)
  assert.equal(data.book.people.person?.provisional, true)
  assert.equal(data.book.people.person?.identityId, 'identity')
  assert.equal(data.book.faces[face.id]?.fileId, 'file')
  assert.deepEqual(data.book.faces[face.id]?.rejected, ['a', 'z'])
  const empty = await inventory({} as Tx, { ...scope, config, resultIds: [] })
  assert.deepEqual(empty.book, { people: {}, faces: {} })
})

test('People ingestion rejects mismatched scope or source version before writing', async () => {
  const tx = { $queryRaw: () => [{ id: 'result', ...scope, fileId: 'file', version }] } as unknown as Tx
  const row = { ...scope, resultId: 'result', version, faces: [face] }
  await assert.rejects(insertSources(tx, [{ ...row, faces: [{ ...face, fileId: 'other' }] }]), /changed/)
  await assert.rejects(insertSources(tx, [{ ...row, version: new Date(0) }]), /changed/)
  await assert.rejects(insertSources(tx, [{ ...row, userId: 'another-owner' }]), /changed/)
  await assert.rejects(insertSources(tx, [{ ...row, profileId: 'another-profile' }]), /changed/)
  await assert.rejects(insertSources(tx, [{ ...row, faces: [{ ...face, space: 'another-profile' }] }]), /changed/)
})

test('a zero-face result records scoped completion without creating any observations', async () => {
  const writes: unknown[] = []
  const tx = {
    $queryRaw: () => [{ id: 'result', ...scope, fileId: 'file', version }],
    aiPeopleSource: { createMany: (args: unknown) => writes.push(args) },
  } as unknown as Tx
  await insertSources(tx, [{ ...scope, resultId: 'result', version, faces: [] }])
  assert.deepEqual(writes, [{ data: [{ ...scope, resultId: 'result', fileId: 'file', version }] }])
})

test('People save writes only the changed scoped face row, not sibling observations', async () => {
  const sibling = { ...face, id: digest('sibling'), slot: 1 }
  const before: Book = { people: {}, faces: { [face.id]: face, [sibling.id]: sibling } }
  const after: Book = { ...before, faces: { ...before.faces, [face.id]: { ...face, core: true } } }
  const updates: unknown[] = []
  const tx = { aiPeopleFace: { updateMany: (args: unknown) => {
    updates.push(args)
    return { count: 1 }
  } } } as unknown as Tx
  await save(tx, { ...scope, before, after })
  assert.deepEqual(updates, [{
    where: { ...scope, id: face.id, resultId: 'result', fileId: 'file', slot: 0 },
    data: { clusterId: 'person', confirmed: false, core: true, suggestion: null, alternative: null, skipped: false, ignored: false },
  }])
  await assert.rejects(save(tx, { ...scope, profileId: 'another-profile', before, after }), /changed/)
  assert.equal(updates.length, 1)
})

test('live ignored observations are kept in the ignored inventory and excluded from active', async () => {
  const ignored = { ...face, id: digest('ignored'), personId: null, confirmed: false, core: false, ignored: true }
  const tx = {
    $queryRaw: () => [{ id: 'result', fileId: 'file', version, status: 'active', deletedAt: null, date: version, saved: version, available: 1, ready: 0 }],
    aiPeopleFace: { findMany: () => [{ ...faceData('owner', ignored), rejections: [] }] },
    aiCluster: { findMany: () => [] },
  } as unknown as Tx
  const data = await inventory(tx, { ...scope, config })
  assert.deepEqual([...data.active], [])
  assert.deepEqual([...(data.ignored ?? [])], [ignored.id])
  assert.equal(data.book.faces[ignored.id]?.ignored, true)
})

test('People save moves vetoes on merge and restores them on undo without touching unrelated vetoes', async () => {
  const target = { id: 'target', name: null, hidden: false, coverId: null }
  const source = { ...target, id: 'source' }
  const before: Book = {
    people: { source, target },
    faces: { [face.id]: { ...face, rejected: ['source', 'other'] } },
  }
  const after: Book = {
    people: { target },
    faces: { [face.id]: { ...face, rejected: ['target', 'other'] } },
  }
  const writes: unknown[] = []
  const tx = {
    aiCluster: {
      create: () => writes.push('restore person'),
      deleteMany: () => writes.push('delete person'),
    },
    aiPeopleFace: { count: () => 0, updateMany: () => ({ count: 1 }) },
    aiPeopleRejection: {
      count: () => 0,
      deleteMany: (args: unknown) => writes.push(args),
      createMany: (args: unknown) => writes.push(args),
    },
  } as unknown as Tx
  await save(tx, { ...scope, before, after })
  await save(tx, { ...scope, before: after, after: before })
  const veto = { ...scope, faceId: face.id }
  assert.deepEqual(writes, [
    { where: { ...veto, clusterId: { in: ['source'] } } },
    { data: [{ ...veto, clusterId: 'target' }] },
    'delete person',
    'restore person',
    { where: { ...veto, clusterId: { in: ['target'] } } },
    { data: [{ ...veto, clusterId: 'source' }] },
  ])
})

test('saving local cluster state never writes linked identity attributes', async () => {
  const person = { id: 'person', identityId: 'identity', name: 'Name', hidden: true, coverId: face.id }
  const before = { people: { person }, faces: {} }
  const after = { ...before, people: { person: { ...person, provisional: true } } }
  const writes: unknown[] = []
  const tx = { aiCluster: { update: (args: unknown) => writes.push(args) } } as unknown as Tx
  await save(tx, { ...scope, before, after })
  assert.deepEqual(writes, [{ where: { ...scope, id: person.id }, data: { provisional: true, separated: [] } }])
})

test('stale epochs cannot run or seed grouping, and an existing disabled scope stays disabled', async () => {
  let scopeReads = 0
  const tx = {
    $executeRaw: () => 1,
    $queryRaw: (sql: TemplateStringsArray) => sql.join('').includes('scope_epoch') ? [{ scopeEpoch: 3 }] : [{ id: 'owner' }],
    user: { findFirst: () => ({ aiVectorPolicy: { face: true }, aiPeopleState: { enabled: true, revision: 8 } }) },
    aiPeopleScope: { findUnique: () => { scopeReads++; return { enabled: false } } },
  } as unknown as Tx
  assert.equal(await lockWorkScope(tx, { ...scope, revision: 8, scopeEpoch: 2, createMissing: true }), undefined)
  assert.equal(scopeReads, 0)
  assert.equal(await lockWorkScope(tx, { ...scope, revision: 8, scopeEpoch: 3, createMissing: true }), undefined)
  assert.equal(scopeReads, 1)
})
