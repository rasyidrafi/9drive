import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { containsDirectory, fileSelectionError, listenForFileDrops } from '../src/lib/file-drop.ts'
import { hasFileFilters } from '../src/lib/drive-listing.ts'

function setup() {
  const target = new EventTarget()
  target.document = { querySelector: () => null }
  const state = { visible: false, drops: [] }
  const stop = listenForFileDrops({
    target,
    show: value => { state.visible = value },
    onDrop: data => state.drops.push(data),
  })
  function fire(type, dataTransfer = { types: ['Files'] }) {
    const event = Object.assign(new Event(type, { cancelable: true }), { dataTransfer })
    target.dispatchEvent(event)
    return event
  }
  return { target, state, fire, stop }
}

test('external file drops survive nested enters, prevent navigation and submit only once', () => {
  const { fire, state, stop } = setup()
  fire('dragenter')
  fire('dragenter')
  fire('dragleave')
  assert.equal(state.visible, true)
  const data = { types: ['Files', 'text/plain'], files: [new File(['a'], 'one.txt')] }
  assert.equal(fire('dragover', data).defaultPrevented, true)
  assert.equal(data.dropEffect, 'copy')
  assert.equal(fire('drop', data).defaultPrevented, true)
  assert.equal(state.visible, false)
  assert.deepEqual(state.drops, [data])
  stop()
  assert.equal(fire('drop', data).defaultPrevented, false)
  assert.equal(state.drops.length, 1)
})

test('internal moves, native dialogs and canceled drags do not start uploads', () => {
  const { target, state, fire, stop } = setup()
  assert.equal(fire('drop', { types: ['text/plain'] }).defaultPrevented, false)
  for (const type of ['dragleave', 'dragend', 'blur']) {
    fire('dragenter')
    fire(type)
    assert.equal(state.visible, false)
  }
  target.document.querySelector = () => ({ open: true })
  assert.equal(fire('drop').defaultPrevented, false)
  assert.deepEqual(state.drops, [])
  stop()
})

test('reject directories and mixed Gallery selections without losing Drive file support', () => {
  assert.equal(containsDirectory({ items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) }] }), true)
  assert.equal(containsDirectory({ items: [{ kind: 'file' }] }), false)
  const photo = new File(['x'], 'photo.jpg', { type: 'image/jpeg' })
  const text = new File(['x'], 'note.txt', { type: 'text/plain' })
  assert.equal(fileSelectionError([photo, text], false), null)
  assert.equal(fileSelectionError([photo, new File(['x'], 'img.HEIC')], true), null)
  assert.match(fileSelectionError([photo, text], true), /Gallery/)
  assert.match(fileSelectionError([], false), /No files/)
  assert.match(fileSelectionError([new File([], 'empty')], false), /Empty/)
})

test('a folder alone is not a filtered empty state', () => {
  assert.equal(hasFileFilters(new URLSearchParams('folderId=abc&q=+')), false)
  assert.equal(hasFileFilters(new URLSearchParams('folderId=abc&minSize=0')), true)
  assert.equal(hasFileFilters(new URLSearchParams('kind=image')), true)
})
