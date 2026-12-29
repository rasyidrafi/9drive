import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { peopleViews, views, type ReadCluster, type ReadFace } from '../../src/modules/ai/people/views.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'

const profileId = 'a'.repeat(64)
const date = new Date('2027-01-18T00:00:00.000Z')

function readFace(overrides: Partial<ReadFace> & Pick<ReadFace, 'id' | 'fileId' | 'personId'>): ReadFace {
  return { profileId, date, slot: 0, confirmed: true, core: true, skipped: false,
    suggestion: null, alternative: null, ...overrides }
}

function cluster(id: string, coverId: string | null): ReadCluster {
  return { id, identityId: null, name: null, hidden: false, coverId, provisional: false }
}

test('ignored observations stay out of albums, unassigned, review, cards and cover candidates', () => {
  const rows = [
    readFace({ id: 'assigned', fileId: 'assigned-file', personId: 'person' }),
    readFace({ id: 'ignored', fileId: 'ignored-file', personId: 'person', ignored: true, frameCount: 3,
      confirmed: false, suggestion: 'choice-a', alternative: 'choice-b' }),
    readFace({ id: 'unassigned', fileId: 'unassigned-file', personId: null, confirmed: false }),
    readFace({ id: 'choice-a-member', fileId: 'choice-a-file', personId: 'choice-a' }),
    readFace({ id: 'choice-b-member', fileId: 'choice-b-file', personId: 'choice-b' }),
  ]
  const clusters = new Map([
    ['person', cluster('person', 'ignored')],
    ['choice-a', cluster('choice-a', null)],
    ['choice-b', cluster('choice-b', null)],
  ])
  const page = peopleViews({ clusters, faces: rows })

  assert.equal(page.people.find(person => person.id === 'person')?.photoCount, 1)
  assert.equal(page.people.find(person => person.id === 'person')?.coverId, 'assigned')
  assert.equal(page.list({ view: 'person', personId: 'person', offset: 0, limit: 10 }).total, 1)
  assert.deepEqual(page.list({ view: 'unassigned', offset: 0, limit: 10 }).items.map(face => face.id), ['unassigned'])
  assert.equal(page.list({ view: 'review', offset: 0, limit: 10 }).total, 0)
  assert.deepEqual(page.list({ view: 'ignored', offset: 0, limit: 10 }).items.map(face => ({
    id: face.id, personId: face.personId, ignored: face.ignored, frameCount: face.frameCount,
    suggestion: face.suggestion, alternative: face.alternative,
  })), [{ id: 'ignored', personId: null, ignored: true, frameCount: 3, suggestion: null, alternative: null }])
})

test('inventory views expose ignored live rows without treating them as active or counting empty frame lists as zero', () => {
  const active: Face = { id: 'active', fileId: 'active-file', resultId: 'result', slot: 0, space: profileId,
    personId: null, confirmed: false, rejected: [], suggestion: null, skipped: false, frames: [1, 2] }
  const ignored: Face = { ...active, id: 'ignored', fileId: 'ignored-file', ignored: true, frames: [4, 5, 6] }
  const splitEmpty: Face = { ...active, id: 'split-empty', fileId: 'split-file', ignored: true, frames: [] }
  const book: Book = { people: {}, faces: { active, ignored, 'split-empty': splitEmpty } }
  const result = views({ book, active: new Set([active.id]), ignored: new Set([ignored.id, splitEmpty.id]),
    dates: new Map([[active.fileId, date], [ignored.fileId, date], [splitEmpty.fileId, date]]),
    need: [], stale: [], indexed: new Set() })

  assert.deepEqual(result.list({ view: 'unassigned', offset: 0, limit: 10 }).items.map(face => face.id), ['active'])
  assert.deepEqual(result.list({ view: 'ignored', offset: 0, limit: 10 }).items.map(face => [face.id, face.frameCount]), [
    ['ignored', 3], ['split-empty', 1],
  ])
  assert.equal(result.people.length, 0)
})
