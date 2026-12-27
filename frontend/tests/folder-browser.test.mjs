import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { folderIndex } from '../src/lib/folder-browser.ts'

const folders = [
  { id: 'b', name: 'Tugas', parentId: null },
  { id: 'a', name: 'Ayam' },
  { id: 'c', name: 'Design', parentId: 'b' },
  { id: 'd', name: 'Illustrations', parentId: 'c' },
  { id: 'e', name: 'Design', parentId: 'a' },
]

test('browse one level at a time, keeping the root and full nested destination', () => {
  const { list, path } = folderIndex(folders)
  assert.deepEqual(list('', '').map(f => f.id), ['a', 'b'])
  assert.deepEqual(list('b', '').map(f => f.id), ['c'])
  assert.deepEqual(list('d', ''), [])
  assert.deepEqual(path('d').map(f => f.name), ['My drive', 'Tugas', 'Design', 'Illustrations'])
  assert.deepEqual(path('').map(f => f.id), [''])
})

test('search can disambiguate identical folder names in different branches', () => {
  const { list, path } = folderIndex([...folders, ...folders])
  const found = list('d', '  DESIGN ')
  assert.equal(found.length, 2)
  assert.deepEqual(found.map(f => path(f.id).at(-2).name).sort(), ['Ayam', 'Tugas'])
})

test('missing and cyclic parents never resolve to a valid destination', () => {
  const { path } = folderIndex([{ id: '1', name: 'a', parentId: '2' }, { id: '2', name: 'b', parentId: '1' }])
  assert.deepEqual(path('missing'), [])
  assert.deepEqual(path('1'), [])
})
