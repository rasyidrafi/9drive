import { ticketFor } from './upload-storage-fixture.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, jest, mock, onTestFinished, spyOn, test } from 'bun:test'
import { createUploadActions, setAuthSession } from './upload-test-bundle.mjs'

beforeEach(() => {
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  } })
  setAuthSession({ accessToken: 'initial', sessionId: 'refresh', user: { id: 'test-user' } })
})
afterEach(() => { mock.restore() })

test('uploads each part directly and acknowledges its digest', async () => {
  const file = new File(['abcdef'], 'file.txt')
  const digest = text => createHash('sha256').update(text).digest('hex')
  const requests = []
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const path = new URL(url, 'https://app.test').pathname.replace(/^\/api\//, '/')
    requests.push([path, options])
    if (path.endsWith('/init')) return Response.json({ sessionId: 's', provider: 's3', partSize: 4 })
    if (path.includes('/part/')) return ticketFor(options)
    if (path === '/object') return new Response(null, { status: 200 })
    if (path.includes('/ack/')) return JSON.parse(options.body).offset === 0
      ? Response.json({ status: 'uploading', offset: 4, partSize: 4 }) : Response.json({ status: 'completed' })
    throw new Error(`unexpected path ${path}`)
  })
  let progress
  const upload = createUploadActions(value => { progress = value }, () => {})
  await upload.uploadFiles({ files: [file], identities: [{ sha256: digest('abcdef'), allowDuplicate: false }], folderId: null })
  assert.equal(progress.status, 'done')
  assert.deepEqual(requests.map(([path]) => path), ['/uploads/resumable/init', '/uploads/resumable/part/s', '/object', '/uploads/resumable/ack/s', '/uploads/resumable/part/s', '/object', '/uploads/resumable/ack/s'])
  assert.deepEqual(JSON.parse(requests[1][1].body), { offset: 0, bytes: 4, sha256: digest('abcd') })
  assert.deepEqual(JSON.parse(requests[4][1].body), { offset: 4, bytes: 2, sha256: digest('ef') })
  assert.equal(requests[2][1].credentials, 'omit')
  assert.equal(requests[2][1].redirect, 'error')
  assert.equal(await requests[2][1].body.text(), 'abcd')
})

test('unsupported provider fails without sending file bytes', async () => {
  const calls = []
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    calls.push(String(url))
    return Response.json({ sessionId: 's', provider: 'google_drive' })
  })
  const file = new File(['x'], 'x')
  let progress
  const upload = createUploadActions(value => { progress = value }, () => {})
  await upload.uploadFiles({ files: [file], identities: [{ sha256: createHash('sha256').update('x').digest('hex'), allowDuplicate: false }], folderId: null })
  assert.equal(progress.files[0].errorCode, 'DIRECT_UPLOAD_UNSUPPORTED')
  assert.equal(calls.length, 1)
})

test('expired direct ticket reconciles progress before requesting a fresh authorized ticket', async () => {
  const calls = []
  let tickets = 0
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const path = new URL(url, 'https://app.test').pathname.replace(/^\/api\//, '/')
    calls.push(path)
    if (path.endsWith('/init')) return Response.json({ sessionId: 's', provider: 's3', partSize: 4 })
    if (path.includes('/status/')) return Response.json({ status: 'uploading', offset: 0, partSize: 4 })
    if (path.includes('/part/')) {
      assert.equal(options.headers.get('Authorization'), 'Bearer initial')
      return ticketFor(options, String(++tickets))
    }
    if (path === '/object') {
      assert.equal(options.credentials, 'omit')
      assert.equal(options.headers.has('Authorization'), false)
      return new Response(null, { status: tickets === 1 ? 403 : 200 })
    }
    if (path.includes('/ack/')) return Response.json({ status: 'completed' })
    throw new Error(`unexpected path ${path}`)
  })
  let progress
  const upload = createUploadActions(value => { progress = value }, () => {})
  await upload.uploadFiles({ files: [new File(['x'], 'x')], identities: [{ sha256: createHash('sha256').update('x').digest('hex'), allowDuplicate: false }], folderId: null })
  assert.equal(progress.status, 'done')
  assert.equal(localStorage.getItem('9drive.sessionId'), 'refresh')
  assert.deepEqual(calls, ['/uploads/resumable/init', '/uploads/resumable/part/s', '/object', '/uploads/resumable/status/s', '/uploads/resumable/part/s', '/object', '/uploads/resumable/ack/s'])
})

test('repeated forbidden tickets stop after bounded retries', async () => {
  let tickets = 0
  let statuses = 0
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const path = new URL(url, 'https://app.test').pathname.replace(/^\/api\//, '/')
    if (path.endsWith('/init')) return Response.json({ sessionId: 's', provider: 's3', partSize: 4 })
    if (path.includes('/status/')) { statuses++; return Response.json({ status: 'uploading', offset: 0, partSize: 4 }) }
    if (path.includes('/part/')) { tickets++; return ticketFor(options) }
    if (path === '/object') return new Response(null, { status: 403 })
    throw new Error(`unexpected path ${path}`)
  })
  let progress
  const upload = createUploadActions(value => { progress = value }, () => {})
  await upload.uploadFiles({ files: [new File(['x'], 'x')], identities: [{ sha256: createHash('sha256').update('x').digest('hex'), allowDuplicate: false }], folderId: null })
  assert.equal(progress.status, 'error')
  assert.equal(tickets, 4)
  assert.equal(statuses, 4)
})

test('rejects a signed upload response that attempts to send authorization to storage', async () => {
  const calls = []
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const path = new URL(url, 'https://app.test').pathname.replace(/^\/api\//, '/')
    calls.push(path)
    if (path.endsWith('/init')) return Response.json({ sessionId: 's', provider: 's3', partSize: 4 })
    if (path.includes('/part/')) return ticketFor(options, 'ticket', { Authorization: 'secret' })
    if (path.includes('/status/')) return Response.json({ status: 'uploading', offset: 0, partSize: 4 })
    throw new Error(`unexpected path ${path}`)
  })
  let progress
  const upload = createUploadActions(value => { progress = value }, () => {})
  await upload.uploadFiles({ files: [new File(['x'], 'x')], identities: [{ sha256: createHash('sha256').update('x').digest('hex'), allowDuplicate: false }], folderId: null })
  assert.equal(progress.status, 'error')
  assert.equal(calls.includes('/object'), false)
})

test('reconciles a lost acknowledgement and resumes at the server offset', async () => {
  const uploaded = []
  let acknowledgements = 0
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const path = new URL(url, 'https://app.test').pathname.replace(/^\/api\//, '/')
    if (path.endsWith('/init')) return Response.json({ sessionId: 's', provider: 's3', partSize: 4 })
    if (path.includes('/part/')) return ticketFor(options)
    if (path === '/object') { uploaded.push(await options.body.text()); return new Response(null, { status: 200 }) }
    if (path.includes('/ack/')) {
      if (++acknowledgements === 1) throw new TypeError('network error')
      return Response.json({ status: 'completed' })
    }
    if (path.includes('/status/')) return Response.json({ status: 'uploading', offset: 4, partSize: 4 })
    throw new Error(`unexpected path ${path}`)
  })
  let progress
  const upload = createUploadActions(value => { progress = value }, () => {})
  await upload.uploadFiles({ files: [new File(['abcdef'], 'x')], identities: [{ sha256: createHash('sha256').update('abcdef').digest('hex'), allowDuplicate: false }], folderId: null })
  assert.equal(progress.status, 'done')
  assert.deepEqual(uploaded, ['abcd', 'ef'])
})

for (const stalledPhase of ['part', 'put', 'ack']) {
  test(`a stalled ${stalledPhase} is aborted and status is checked before any replay`, async () => {
    jest.useFakeTimers()
    onTestFinished(() => jest.useRealTimers())
    const stalled = Promise.withResolvers()
    const calls = []
    spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      const path = new URL(url, 'https://app.test').pathname.replace(/^\/api\//, '/')
      const phase = path === '/object' ? 'put' : path.split('/')[3]
      const attempted = calls.includes(phase)
      calls.push(phase)
      if (phase === stalledPhase && !attempted) {
        stalled.resolve(options.signal)
        return new Promise(() => {})
      }
      if (phase === 'init') return Response.json({ sessionId: 's', provider: 's3', partSize: 4 })
      if (phase === 'part') return ticketFor(options)
      if (phase === 'put') return new Response(null, { status: 200 })
      if (phase === 'ack' || (phase === 'status' && stalledPhase === 'ack')) return Response.json({ status: 'completed' })
      if (phase === 'status') return Response.json({ status: 'uploading', offset: 0 })
      throw new Error(`unexpected path ${path}`)
    })
    let progress
    const upload = createUploadActions(value => { progress = value }, () => {})
    const work = upload.uploadFiles({
      files: [new File(['x'], 'x')], identities: [{ sha256: createHash('sha256').update('x').digest('hex'), allowDuplicate: false }], folderId: null,
    })
    const signal = await stalled.promise
    assert.equal(signal.aborted, false)
    await jest.advanceTimersByTimeAsync(60_001)
    assert.equal(signal.aborted, true)
    const timeoutCalls = calls.slice()
    assert.equal(timeoutCalls.at(-1), 'status')
    await jest.advanceTimersByTimeAsync(100)
    await work
    assert.equal(progress.status, 'done')
    assert.deepEqual(calls, stalledPhase === 'ack' ? ['init', 'part', 'put', 'ack', 'status'] : [
      ...timeoutCalls, 'part', 'put', 'ack',
    ])
  })
}

for (const [code, expected, status] of [
  ['UPLOAD_PROVIDER_UNSUPPORTED', 'DIRECT_UPLOAD_UNSUPPORTED', 400],
  ['DIRECT_UPLOAD_UNSUPPORTED', 'DIRECT_UPLOAD_UNSUPPORTED', 502],
  ['UPLOAD_DIGEST_MISMATCH', 'UPLOAD_DIGEST_MISMATCH', 409],
  ['UPLOAD_REQUEST_CONFLICT', 'UPLOAD_REQUEST_CONFLICT', 409],
  ['UPLOAD_PART_MISMATCH', 'DIRECT_UPLOAD_PROVIDER', 409],
  ['S3_MULTIPART_FAILED', 'DIRECT_UPLOAD_PROVIDER', 502],
]) {
  test('storage errors remain visible for ' + code, async () => {
    let calls = 0
    spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls++
      return Response.json({ code, message: 'Direct storage error' }, { status, headers: { 'Retry-After': '300' } })
    })
    let progress
    const upload = createUploadActions(value => { progress = value }, () => {})
    await upload.uploadFiles({ files: [new File(['x'], 'x')], identities: [{ sha256: createHash('sha256').update('x').digest('hex'), allowDuplicate: false }], folderId: null })
    assert.equal(progress.files[0].errorCode, expected)
    assert.equal(progress.files[0].canRetry, expected === 'DIRECT_UPLOAD_PROVIDER')
    assert.equal(calls, 1)
  })
}

test('an unsigned or incorrectly bound upload target cannot receive a file', async () => {
  const calls = []
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const path = new URL(url, 'https://app.test').pathname
    calls.push(path)
    if (path.endsWith('/init')) return Response.json({ sessionId: 's', provider: 's3', partSize: 4 })
    if (path.includes('/part/')) {
      const ticket = await ticketFor(options).json()
      return Response.json({ ...ticket, url: 'https://storage.test/object' })
    }
    throw new Error('Unexpected request')
  })
  let progress
  const upload = createUploadActions(value => { progress = value }, () => {})
  await upload.uploadFiles({ files: [new File(['x'], 'x')], identities: [{ sha256: createHash('sha256').update('x').digest('hex'), allowDuplicate: false }], folderId: null })
  assert.equal(progress.files[0].errorCode, 'DIRECT_UPLOAD_UNSUPPORTED')
  assert.equal(calls.length, 2)
})
