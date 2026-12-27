import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { createShareDialog } from '../src/lib/share-dialog.ts'

const fileA = { id: 'a', name: 'First file' }
const fileB = { id: 'b', name: 'Second file' }
const link = (id) => `https://example.test/share/${id}`

function setup(overrides = {}) {
  return createShareDialog({
    createLink: async (id) => link(id),
    createPublicLink: async (id) => link(`public-${id}`),
    copyLink: async () => {},
    ...overrides,
  })
}

test('a late response cannot replace the name or URL of the latest selected file', async () => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const requests = new Map()
  const share = setup({
    createLink(id, signal) {
      requests.set(id, signal)
      return id === 'a' ? first.promise : second.promise
    },
  })
  const old = share.open(fileA)
  const current = share.open(fileB)
  assert.equal(requests.get('a').aborted, true)
  assert.equal(share.getSnapshot().file, fileB)
  assert.equal(share.getSnapshot().pending, true)
  assert.equal(share.getSnapshot().url, '')

  second.resolve(link('b'))
  await current
  const ready = share.getSnapshot()
  assert.equal(ready.file, fileB)
  assert.equal(ready.url, link('b'))
  first.resolve(link('a'))
  await old
  assert.equal(share.getSnapshot(), ready)
})

test('closing aborts an unresolved request and keeps the dialog closed on completion', async () => {
  const result = Promise.withResolvers()
  let pendingSignal
  const share = setup({ createLink: (_id, signal) => { pendingSignal = signal; return result.promise } })
  const request = share.open(fileA)
  share.close()
  assert.equal(pendingSignal.aborted, true)
  result.resolve(link('a'))
  await request
  assert.equal(share.getSnapshot(), null)
})

test('a late error does not affect a reopened dialog, including for the same file', async () => {
  const first = Promise.withResolvers()
  let requests = 0
  const share = setup({ createLink: async (id) => ++requests === 1 ? first.promise : link(id) })
  const old = share.open(fileA)
  share.close()
  await share.open(fileA)
  first.reject(new Error('old request failed'))
  await old
  assert.equal(share.getSnapshot().url, link('a'))
  assert.equal(share.getSnapshot().error, '')
})

test('stale copy callbacks cannot copy the new file or update its feedback', async () => {
  const pending = Promise.withResolvers()
  const written = []
  const share = setup({ copyLink: (url) => { written.push(url); return pending.promise } })
  await share.open(fileA)
  const old = share.getSnapshot()
  const copying = share.copy(old)
  await share.open(fileB)
  const current = share.getSnapshot()
  await share.copy(old)
  pending.resolve()
  await copying
  assert.deepEqual(written, [link('a')])
  assert.equal(share.getSnapshot(), current)
  assert.equal(current.copied, false)
})

test('a superseded Google Drive permission response cannot expose its URL or copy it', async () => {
  const pending = Promise.withResolvers()
  const requests = []
  const share = setup({
    createPublicLink(id, signal) { requests.push([id, signal]); return pending.promise },
    copyLink: assert.fail,
  })
  await share.open(fileA)
  const publicRequest = share.makePublic(share.getSnapshot())
  assert.equal(share.getSnapshot().makingPublic, true)
  await share.open(fileB)
  const current = share.getSnapshot()
  assert.equal(requests[0][0], 'a')
  assert.equal(requests[0][1].aborted, true)
  pending.resolve(link('public-a'))
  await publicRequest
  assert.equal(share.getSnapshot(), current)
  assert.equal(current.publicUrl, '')
  assert.equal(current.makingPublic, false)
})
