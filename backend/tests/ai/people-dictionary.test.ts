import assert from 'node:assert/strict'
import test from 'node:test'
import { digest, inverse, restore } from '../../src/modules/ai/people-repository.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'
import { views } from '../../src/modules/ai/people/views.js'

const personId = '621ae668-9030-4fd5-8e52-c9cb61574f7b'
const face: Face = {
  id: digest('face'), fileId: 'file', jobId: 'job', slot: 0, space: 'space',
  personId: null, confirmed: false, rejected: [], suggestion: null, skipped: false,
}

test('People inverse and views only use own dictionary entries', () => {
  const inheritedId = 'constructor'
  const person = { id: inheritedId, name: null, hidden: false, coverId: null }
  const book: Book = { people: { [inheritedId]: person }, faces: {} }
  const empty: Book = { people: {}, faces: {} }
  assert.deepEqual(inverse(empty, book), { people: { [inheritedId]: null }, faces: {} })
  assert.equal(views({
    book, active: new Set([inheritedId]), dates: new Map(), need: [], stale: [], indexed: new Set(),
  }).list({ view: 'unassigned', personId: undefined, offset: 0, limit: 20 }).total, 0)
})

test('People undo rejects malformed or mismatched persisted rows', () => {
  const book: Book = { people: {}, faces: { [face.id]: face } }
  const active = new Set([face.id])
  const invalid = [
    { people: { ['__proto__']: null }, faces: {} },
    {
      people: {
        [personId]: {
          id: '374affcf-0171-4dfe-96b8-cf96b356b383', name: null, hidden: false, coverId: null,
        },
      },
      faces: {},
    },
    { people: {}, faces: { [digest('other')]: face } },
    { people: {}, faces: { [face.id]: { ...face, jobId: 'another-job' } } },
    { people: {}, faces: { [face.id]: { ...face, unexpected: true } } },
  ]
  for (const entry of invalid) assert.throws(() => restore(book, { active, entry }), /changed/)
})

test('People undo repairs inherited-looking references without modifying current or saved rows', () => {
  const book: Book = { people: {}, faces: { [face.id]: face } }
  const saved = { ...face, personId: 'constructor', suggestion: '__proto__', rejected: ['toString'] }
  const entry = { people: {}, faces: { [face.id]: saved } }
  const active = new Set([face.id])
  assert.deepEqual(restore(book, { active, entry }), book)
  assert.equal(saved.personId, 'constructor')
  assert.equal(saved.suggestion, '__proto__')
  assert.deepEqual(saved.rejected, ['toString'])
})
