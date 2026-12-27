import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { digest, inverse } from '../../src/modules/ai/people-repository.js'
import { operationEntry, undoOperation } from '../../src/modules/ai/people/history.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'
import { views } from '../../src/modules/ai/people/views.js'

const personId = '621ae668-9030-4fd5-8e52-c9cb61574f7b'
const face: Face = {
  id: digest('face'), fileId: 'file', resultId: 'result', slot: 0, space: 'space',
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
    { people: {}, faces: { [face.id]: { ...face, pending: true } } },
    { people: {}, faces: { [face.id]: { ...face, unexpected: true } } },
  ]
  for (const before of invalid) {
    const entry = { before, after: { people: {}, faces: {} } }
    assert.throws(() => undoOperation(book, { active, entry }), /invalid/)
  }
})

test('People undo does not restore decisions from a different source', () => {
  const book: Book = { people: {}, faces: { [face.id]: face } }
  const before = { ...book, faces: { [face.id]: { ...face, skipped: true, resultId: 'another-result' } } }
  const entry = operationEntry(before, { after: book })
  assert.deepEqual(undoOperation(book, { active: new Set([face.id]), entry }), book)
})

test('People undo repairs inherited-looking references without modifying current or saved rows', () => {
  const book: Book = { people: {}, faces: { [face.id]: face } }
  const saved = { ...face, personId: 'constructor', suggestion: '__proto__', rejected: ['toString'] }
  const entry = operationEntry({ ...book, faces: { [face.id]: saved } }, { after: book })
  const active = new Set([face.id])
  assert.deepEqual(undoOperation(book, { active, entry }), book)
  assert.equal(saved.personId, 'constructor')
  assert.equal(saved.suggestion, '__proto__')
  assert.deepEqual(saved.rejected, ['toString'])
})
