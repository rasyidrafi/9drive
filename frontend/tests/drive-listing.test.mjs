import assert from 'node:assert/strict'
import test from 'node:test'
import { createLatestDriveRequest, driveFilesPath, driveLocation } from '../src/lib/drive-listing.ts'

test('the file path changes for every filter, including filter-only searches and clearing', () => {
  const unfiltered = new URLSearchParams({ folderId: 'parent', q: ' budget ' })
  assert.equal(driveFilesPath(unfiltered), '/files?folderId=parent&q=budget')
  const filters = {
    kind: 'pdf', accountId: 'account', minSize: '0', maxSize: '1024',
    startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-01-02T00:00:00.000Z',
  }
  for (const [key, value] of Object.entries(filters)) {
    const filtered = new URLSearchParams(unfiltered)
    filtered.set(key, value)
    assert.notEqual(driveFilesPath(filtered), driveFilesPath(unfiltered))
    assert.equal(new URL(driveFilesPath(filtered), 'https://example.test').searchParams.get(key), value)
    filtered.delete('q')
    filtered.delete('folderId')
    assert.equal(driveFilesPath(filtered), `/files?${new URLSearchParams({ [key]: value })}`)
    filtered.delete(key)
    assert.equal(driveFilesPath(filtered), '/files')
  }
})

test('equivalent routes use the same request path', () => {
  assert.equal(
    driveFilesPath(new URLSearchParams('kind=pdf&q=+budget+&ignored=1&folderId=parent')),
    driveFilesPath(new URLSearchParams('folderId=parent&q=budget&kind=pdf')),
  )
})

test('a slow response cannot replace a newer response, even if it ignores abort', async () => {
  const request = createLatestDriveRequest()
  const slow = Promise.withResolvers()
  const results = []
  let oldSignal
  const oldRun = request.run((signal) => {
    oldSignal = signal
    return slow.promise
  }, (data) => results.push(data))

  await request.run(async (signal) => {
    assert.equal(signal.aborted, false)
    return 'new'
  }, (data) => results.push(data))
  assert.equal(oldSignal.aborted, true)
  slow.resolve('old')
  await oldRun
  assert.deepEqual(results, ['new'])
})

test('aborted request errors are ignored; current request errors are reported', async () => {
  const request = createLatestDriveRequest()
  const slow = Promise.withResolvers()
  const errors = []
  const fail = (error) => errors.push(error.message)
  const oldRun = request.run(() => slow.promise, assert.fail, fail)
  await request.run(async () => { throw new Error('current') }, assert.fail, fail)
  slow.reject(new Error('old'))
  await oldRun
  assert.deepEqual(errors, ['current'])
})

test('cleanup invalidates a pending request even without a replacement', async () => {
  const request = createLatestDriveRequest()
  const slow = Promise.withResolvers()
  const pending = request.run(() => slow.promise, assert.fail, assert.fail)
  request.cancel()
  slow.resolve('closed or unmounted')
  await pending
})

test('search has its own route for text and filters; clearing restores the original folder', () => {
  for (const query of ['q=Imgasd', 'kind=photo', 'minSize=0', 'folderId=parent&q=lake&kind=photo']) {
    const params = new URLSearchParams(query)
    assert.deepEqual(driveLocation(params), { pathname: '/search', search: query })
    assert.deepEqual(driveLocation(params, true), { pathname: '/all-files', search: params.has('folderId') ? 'folderId=parent' : '' })
  }
  assert.deepEqual(driveLocation(new URLSearchParams('folderId=parent&q=+')), { pathname: '/all-files', search: 'folderId=parent' })
  assert.deepEqual(driveLocation(new URLSearchParams()), { pathname: '/all-files', search: '' })
})
