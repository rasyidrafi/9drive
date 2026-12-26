import assert from 'node:assert/strict'
import test from 'node:test'
import { digest, insertSources, inventory, save, type Tx } from '../../src/modules/ai/people-repository.js'
import type { PeopleConfig } from '../../src/modules/ai/people/config.js'
import { faceData } from '../../src/modules/ai/people/storage-rows.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'

const face: Face = {
  id: digest('face'), jobId: 'job', fileId: 'file', slot: 0, space: 'space', personId: 'person',
  confirmed: false, skipped: false, rejected: [], suggestion: null,
}
const version = new Date('2027-01-01T00:00:00.000Z')
const config = { spaces: [{ modelId: 'model', modelRevision: 'rev', collection: 'space' }] } as PeopleConfig

test('scoped People reads use owner and requested jobs; failed indexes are not ready', async () => {
  const tx = {
    $queryRaw: (sql: TemplateStringsArray) => {
      assert.match(sql.join(''), /e\.state='indexed'/)
      return [{ id: 'job', fileId: 'file', version, modelId: 'model', modelRevision: 'rev',
        status: 'active', deletedAt: null, date: version, saved: version, space: 'space', ready: 0 }]
    },
    aiPeopleFace: { findMany: ({ where, include }: { where: unknown; include: unknown }) => {
      assert.deepEqual(where, { userId: 'owner', jobId: { in: ['job'] } })
      assert.deepEqual(include, { rejections: { orderBy: { personId: 'asc' }, select: { personId: true } } })
      return [{ ...faceData('owner', face), rejections: [{ personId: 'a' }, { personId: 'z' }] }]
    } },
    aiPerson: { findMany: ({ where }: { where: unknown }) => {
      assert.deepEqual(where, { userId: 'owner', id: { in: ['person', 'a', 'z'] } })
      return [{ id: 'person', userId: 'owner', name: null, hidden: false, coverId: null, provisional: true, separated: [] }]
    } },
  } as unknown as Tx
  const data = await inventory(tx, { userId: 'owner', config, jobIds: ['job'] })
  assert.deepEqual([...data.active], [face.id])
  assert.equal(data.indexed.size, 0)
  assert.equal(data.book.people.person?.provisional, true)
  assert.equal(data.book.faces[face.id]?.fileId, 'file')
  assert.deepEqual(data.book.faces[face.id]?.rejected, ['a', 'z'])
  const empty = await inventory({} as Tx, { userId: 'owner', config, jobIds: [] })
  assert.deepEqual(empty.book, { people: {}, faces: {} })
})

test('People ingestion rejects mismatched source file or stale version before writing', async () => {
  const tx = { $queryRaw: () => [{ id: 'job', userId: 'owner', fileId: 'file', version }] } as unknown as Tx
  const row = { userId: 'owner', jobId: 'job', space: 'space', version, faces: [face] }
  await assert.rejects(insertSources(tx, [{ ...row, faces: [{ ...face, fileId: 'other' }] }]), /changed/)
  await assert.rejects(insertSources(tx, [{ ...row, version: new Date(0) }]), /changed/)
  await assert.rejects(insertSources(tx, [{ ...row, userId: 'another-owner' }]), /changed/)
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
  await save(tx, { userId: 'owner', before, after })
  assert.deepEqual(updates, [{
    where: { userId: 'owner', id: face.id, jobId: 'job', fileId: 'file', slot: 0, space: 'space' },
    data: { personId: 'person', confirmed: false, core: true, suggestion: null, alternative: null, skipped: false },
  }])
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
    aiPerson: {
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
  await save(tx, { userId: 'owner', before, after })
  await save(tx, { userId: 'owner', before: after, after: before })
  const scope = { userId: 'owner', faceId: face.id }
  assert.deepEqual(writes, [
    { where: { ...scope, personId: { in: ['source'] } } },
    { data: [{ ...scope, personId: 'target' }] },
    'delete person',
    'restore person',
    { where: { ...scope, personId: { in: ['target'] } } },
    { data: [{ ...scope, personId: 'source' }] },
  ])
})
