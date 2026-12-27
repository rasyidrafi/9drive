import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { peopleViews, type ReadCluster, type ReadFace } from '../../src/modules/ai/people/views.js'

const a = 'a'.repeat(64)
const s = 'b'.repeat(64)

function face(id: string, profileId: string, file: number, personId: string | null): ReadFace {
  return { id, profileId, fileId: `file-${file}`, date: new Date(file), personId, slot: 0,
    confirmed: true, core: true, skipped: false, suggestion: null, alternative: null }
}

function cluster(id: string, identityId: string | null): ReadCluster {
  return { id, identityId, name: identityId ? 'Rizky' : null, hidden: false, coverId: '4s', provisional: false }
}

function data() {
  const faces = [face('1a', a, 1, 'A7'), face('2a', a, 2, 'A7'), face('3a', a, 3, 'A7'),
    face('3s', s, 3, 'S3'), face('4s', s, 4, 'S3')]
  const profiles = [cluster('A7', 'P1'), cluster('S3', 'P1')]
  return { faces, clusters: new Map(profiles.map(row => [row.id, row])) }
}

test('unified cards deduplicate files, and pagination returns all observations for each selected file', () => {
  const view = peopleViews(data())
  const { id, kind, photoCount, clusterIds, profileIds, coverId } = view.unified[0]
  assert.deepEqual({ id, kind, photoCount, clusterIds, profileIds, coverId }, {
    id: 'P1', kind: 'identity', photoCount: 4, clusterIds: ['A7', 'S3'], profileIds: [a, s], coverId: '4s',
  })
  assert.deepEqual(view.people.map(({ id, photoCount, coverId }) => ({ id, photoCount, coverId })), [
    { id: 'A7', photoCount: 3, coverId: '3a' }, { id: 'S3', photoCount: 2, coverId: '4s' },
  ])
  const overlap = view.list({ view: 'identity', personId: 'P1', offset: 1, limit: 1 })
  assert.equal(overlap.total, 4)
  assert.deepEqual(overlap.items.map(({ id, fileId, profileId }) => ({ id, fileId, profileId })), [
    { id: '3a', fileId: 'file-3', profileId: a }, { id: '3s', fileId: 'file-3', profileId: s },
  ])
})

test('an overlapping file disappearing and reappearing is reflected before counting and pagination', () => {
  const { faces, clusters } = data()
  const trash = faces.filter(face => face.fileId !== 'file-3')
  assert.equal(peopleViews({ clusters, faces: trash }).unified[0].photoCount, 3)
  assert.equal(peopleViews({ clusters, faces }).unified[0].photoCount, 4)
  const withoutA = faces.filter(face => face.profileId !== a)
  assert.equal(peopleViews({ clusters, faces: withoutA }).unified[0].photoCount, 2)
  const another = cluster('A8', 'P2')
  clusters.set(another.id, another)
  assert.equal(peopleViews({ clusters, faces: [...faces, face('5a', a, 5, 'A8')] }).unified.length, 2)
})

test('identity and cluster ID collisions do not combine cards, and hidden groups do not leak into review', () => {
  const { faces, clusters } = data()
  clusters.set('P1', cluster('P1', null))
  clusters.set('A7', { ...cluster('A7', 'P1'), hidden: true })
  clusters.set('S3', { ...cluster('S3', 'P1'), hidden: true })
  faces.push(face('5a', a, 5, 'P1'), { ...face('6a', a, 6, null), confirmed: false, suggestion: 'P1', alternative: 'A7' })
  const view = peopleViews({ faces, clusters })
  assert.deepEqual(view.unified.map(({ id, kind, hidden }) => ({ id, kind, hidden })), [
    { id: 'P1', kind: 'identity', hidden: true }, { id: 'P1', kind: 'cluster', hidden: false },
  ])
  assert.equal(view.list({ view: 'review', offset: 0, limit: 5 }).total, 0)
  assert.equal(view.list({ view: 'unassigned', offset: 0, limit: 5 }).items[0].alternative, null)
})
