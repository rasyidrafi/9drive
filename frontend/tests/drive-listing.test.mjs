import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { createLatestDriveRequest, driveDateFieldValue, driveFilesPath, driveLocation } from '../src/lib/drive-listing.ts'

test('the file path changes for every filter, including filter-only searches and clearing', () => {
  const unfiltered = new URLSearchParams({ folderId: 'parent', q: ' budget ' })
  assert.equal(driveFilesPath(unfiltered), '/files?folderId=parent&q=budget')
  const filters = {
    kind: 'pdf', accountId: 'account', minSize: '0', maxSize: '1024',
    startDate: '2026-01-01', endDate: '2026-01-02',
  }
  for (const [key, value] of Object.entries(filters)) {
    const filtered = new URLSearchParams(unfiltered)
    filtered.set(key, value)
    assert.notEqual(driveFilesPath(filtered), driveFilesPath(unfiltered))
    const expected = key === 'startDate' ? new Date(2026, 0, 1).toISOString()
      : key === 'endDate' ? new Date(2026, 0, 3).toISOString() : value
    assert.equal(new URL(driveFilesPath(filtered), 'https://example.test').searchParams.get(key), expected)
    filtered.delete('q')
    filtered.delete('folderId')
    assert.equal(driveFilesPath(filtered), `/files?${new URLSearchParams({ [key]: expected })}`)
    filtered.delete(key)
    assert.equal(driveFilesPath(filtered), '/files')
  }
})

test('local date filters round-trip as calendar days and include the entire end day', () => {
  const originalTZ = process.env.TZ
  process.env.TZ = 'America/New_York'
  onTestFinished(() => {
    if (originalTZ === undefined) delete process.env.TZ
    else process.env.TZ = originalTZ
  })

  for (const [day, start, end] of [
    ['2025-01-15', '2025-01-15T05:00:00.000Z', '2025-01-16T05:00:00.000Z'],
    ['2025-03-09', '2025-03-09T05:00:00.000Z', '2025-03-10T04:00:00.000Z'],
    ['2025-11-02', '2025-11-02T04:00:00.000Z', '2025-11-03T05:00:00.000Z'],
  ]) {
    const form = { startDate: day, endDate: day }
    const route = driveLocation(new URLSearchParams(form))
    const params = new URLSearchParams(route.search)
    assert.deepEqual(Object.fromEntries(params), form)
    for (const key of Object.keys(form)) assert.equal(driveDateFieldValue(params.get(key)), day)

    const api = new URL(driveFilesPath(params), 'https://example.test').searchParams
    assert.equal(api.get('startDate'), start)
    assert.equal(api.get('endDate'), end)
    const includes = (instant) => Date.parse(api.get('startDate')) <= instant && instant < Date.parse(api.get('endDate'))
    assert.ok(includes(Date.parse(`${day}T12:00:00`)))
    assert.ok(includes(Date.parse(`${day}T23:59:59.999`)))
    assert.ok(!includes(Date.parse(end)))

    const legacy = new URLSearchParams({ startDate: `${day}T00:00:00.000Z`, endDate: `${day}T00:00:00.000Z` })
    assert.equal(driveDateFieldValue(legacy.get('endDate')), day)
    assert.equal(driveFilesPath(legacy), driveFilesPath(params))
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
  const oldRun = request.run({ load: (signal) => {
    oldSignal = signal
    return slow.promise
  }, onSuccess: (data) => results.push(data) })

  await request.run({ load: async (signal) => {
    assert.equal(signal.aborted, false)
    return 'new'
  }, onSuccess: (data) => results.push(data) })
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
  const oldRun = request.run({ load: () => slow.promise, onSuccess: assert.fail, onError: fail })
  await request.run({ load: async () => { throw new Error('current') }, onSuccess: assert.fail, onError: fail })
  slow.reject(new Error('old'))
  await oldRun
  assert.deepEqual(errors, ['current'])
})

test('cleanup invalidates a pending request even without a replacement', async () => {
  const request = createLatestDriveRequest()
  const slow = Promise.withResolvers()
  const pending = request.run({ load: () => slow.promise, onSuccess: assert.fail, onError: assert.fail })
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
