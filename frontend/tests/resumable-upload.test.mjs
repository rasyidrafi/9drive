import { mockDirectFetch } from './upload-storage-fixture.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, jest, mock, onTestFinished, spyOn, test } from 'bun:test'
import { createUploadActions, setAuthSession } from './upload-test-bundle.mjs'

let storage
beforeEach(() => {
  storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
  })
  setAuthSession({ accessToken: 'initial', sessionId: 'refresh', user: { id: 'test-user' } })
})

function setup() {
  const snapshots = []
  let commits = 0
  return {
    ...createUploadActions(snapshot => snapshots.push(snapshot), () => commits++),
    get progress() { return snapshots.at(-1) },
    get commits() { return commits },
    snapshots,
  }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function until(predicate) {
  for (let n = 0; n < 1000; n++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  assert.fail('condition did not become true')
}

const CHUNK = 5 * 1024 * 1024
const S3_PART = 8 * 1024 * 1024
const init = (sessionId, provider = 's3', partSize = S3_PART) => Response.json({ sessionId, provider, partSize }, { status: 201 })
const uploading = (offset, partSize) => Response.json({ status: 'uploading', offset, partSize })
const complete = () => Response.json({ status: 'completed' })
const canceled = () => Response.json({ status: 'canceled' })
const rejected = (status = 400) => Response.json({ message: 'Failed' }, { status })
const pathOf = url => new URL(url, 'https://example.test').pathname.replace(/^\/api\//, '/')
const checkpointRecords = () => [...storage].filter(([key]) => key.startsWith('9drive:upload-checkpoints:'))
const initRequestRecords = () => [...storage].filter(([key]) => key.startsWith('9drive:upload-init-requests:'))
const fileIdentities = new WeakMap()
function testFile(parts, name, options) {
  const file = new File(parts, name, options)
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  fileIdentities.set(file, { sha256: hash.digest('hex'), allowDuplicate: false })
  return file
}
const largeFile = (tail = 'end', lastModified = 5) => testFile([
  new Uint8Array(S3_PART).fill(41), new Uint8Array(S3_PART).fill(57), tail,
], 'private-photo.avif', { lastModified })
const uploadOptions = (files, { folderId = null, targetAccountId } = {}) => ({
  files, identities: files.map(file => fileIdentities.get(file)), folderId, targetAccountId,
})

test('refresh retries the same acknowledgement without resending the part to storage', async () => {
  const upload = setup()
  const file = testFile([new Uint8Array(CHUNK), 'tail'], 'Photo.AVIF')
  const acknowledgements = []
  const parts = []
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) {
      const { requestId, ...body } = JSON.parse(options.body)
      assert.match(requestId, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
      assert.deepEqual(body, {
        fileName: file.name, mimeType: 'image/avif', sizeBytes: String(file.size), folderId: 'folder', targetAccountId: 'storage',
        ...fileIdentities.get(file),
      })
      return init('session', 's3', CHUNK)
    }
    if (path === '/auth/refresh') return Response.json({ accessToken: 'renewed' })
    assert.ok(path.includes('/ack/'))
    const ack = JSON.parse(options.body)
    acknowledgements.push(ack)
    if (acknowledgements.length === 1) return rejected(401)
    assert.equal(options.headers.get('Authorization'), 'Bearer renewed')
    return ack.offset === 0 ? uploading(String(CHUNK)) : complete()
  }, (options, descriptor) => {
    parts.push({ blob: options.body, start: descriptor.offset })
    return new Response(null, { status: 200 })
  })
  await upload.uploadFiles(uploadOptions([file], { folderId: 'folder', targetAccountId: 'storage' }))
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.deepEqual(acknowledgements[0], acknowledgements[1])
  assert.deepEqual(acknowledgements.map(item => item.offset), [0, 0, CHUNK])
  assert.deepEqual(parts.map(part => part.start), [0, CHUNK])
  assert.equal(await parts.at(-1).blob.text(), 'tail')
})

test('status advances over an acknowledged multipart boundary when the response is lost', async () => {
  const upload = setup()
  const partial = 1024 * 1024
  const file = testFile([new Uint8Array(partial), new Uint8Array(partial).fill(2), new Uint8Array(partial).fill(3)], 'video.mp4')
  const calls = []
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init('partial-ack', 's3', partial)
    if (path.includes('/status/')) {
      calls.push('status')
      return uploading(String(2 * partial))
    }
    const { offset, bytes } = JSON.parse(options.body)
    assert.equal(bytes, partial)
    calls.push(offset)
    if (offset === 0) return uploading(String(partial))
    if (offset === partial) throw new TypeError('Lost acknowledgement')
    return complete()
  })
  await upload.uploadFiles(uploadOptions([file]))
  assert.deepEqual(calls, [0, partial, 'status', 2 * partial])
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.ok(upload.snapshots.some(snapshot => snapshot.files[0].status === 'retrying'))
})

test('a temporary refresh outage is retried without discarding the upload session', async () => {
  const upload = setup()
  const file = testFile(['hello'], 'photo.HEIF')
  const calls = []
  let refreshes = 0
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    calls.push(path)
    if (path.endsWith('/init')) return init('single')
    if (path === '/auth/refresh') {
      return ++refreshes === 1 ? rejected(503) : Response.json({ accessToken: 'renewed' })
    }
    const auth = options.headers.get('Authorization')
    if (auth === 'Bearer initial') return rejected(401)
    assert.equal(auth, 'Bearer renewed')
    return path.includes('/status/') ? uploading(0) : complete()
  })

  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.equal(storage.get('9drive.sessionId'), 'refresh')
  assert.deepEqual(calls, [
    '/uploads/resumable/init', '/uploads/resumable/ack/single', '/auth/refresh',
    '/uploads/resumable/status/single', '/auth/refresh', '/uploads/resumable/status/single',
    '/uploads/resumable/ack/single',
  ])
})

test('a lost final acknowledgement reconciled as completed is sent once', async () => {
  const upload = setup()
  const file = testFile(['hello'], 'photo.HEIF')
  const calls = []
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    calls.push(path)
    if (path.endsWith('/init')) {
      assert.equal(JSON.parse(options.body).mimeType, 'image/heif')
      return init('single')
    }
    if (path.includes('/status/')) return complete()
    assert.deepEqual(JSON.parse(options.body), { offset: 0, bytes: file.size, sha256: fileIdentities.get(file).sha256 })
    throw new TypeError('Lost acknowledgement')
  })
  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.deepEqual(calls, ['/uploads/resumable/init', '/uploads/resumable/ack/single', '/uploads/resumable/status/single'])
})

test('the queue rejects a batch without one identity per file', async () => {
  const upload = setup()
  const fetch = mockDirectFetch(() => { throw new Error('must not request') })
  await assert.rejects(upload.uploadFiles({
    files: [testFile(['a'], 'a')], identities: [], folderId: null,
  }), /Upload identities must align with files/)
  assert.equal(fetch.mock.calls.length, 0)
  assert.equal(upload.hasPendingUploads(), false)
})

test('same-name files keep independent stable retry identities', async () => {
  const upload = setup()
  const files = ['a', 'b', 'c'].map(type => testFile([type], 'same.heic', { type: `image/${type}` }))
  const identities = files.map((file, index) => ({ ...fileIdentities.get(file), allowDuplicate: index === 1 }))
  const inits = new Map()
  const chunks = new Map()
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) {
      const { mimeType, sha256, allowDuplicate } = JSON.parse(options.body)
      const type = mimeType.slice(-1)
      assert.deepEqual({ sha256, allowDuplicate }, identities['abc'.indexOf(type)])
      inits.set(type, (inits.get(type) ?? 0) + 1)
      return type === 'a' && inits.get(type) === 1 ? rejected() : init(type)
    }
    const id = path.split('/').at(-1)
    if (path.includes('/status/')) return uploading('0')
    chunks.set(id, (chunks.get(id) ?? 0) + 1)
    return id === 'b' && chunks.get(id) === 1 ? rejected() : complete()
  })
  await upload.uploadFiles({ files, identities, folderId: 'folder', targetAccountId: 'target' })
  assert.deepEqual(upload.progress.files.map(file => file.status), ['error', 'error', 'done'])
  assert.equal(upload.progress.status, 'partial')
  assert.equal(upload.commits, 1)
  await Promise.all([upload.retryFailedUpload(1), upload.retryFailedUpload(1)])
  await upload.retryFailedUpload(0)
  assert.deepEqual(upload.progress.files.map(file => file.status), ['done', 'done', 'done'])
  assert.equal(upload.commits, 3)
  assert.deepEqual(Object.fromEntries(inits), { a: 2, b: 1, c: 1 })
  assert.equal(chunks.get('b'), 2)
})

test('concurrent upload conflicts are reported per file and never retried', async () => {
  const upload = setup()
  const codes = ['DUPLICATE_FILE', 'UPLOAD_IN_PROGRESS']
  const gate = deferred()
  const inits = []
  const chunkPaths = []
  mockDirectFetch(async (url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) {
      const { fileName } = JSON.parse(options.body)
      inits.push(fileName)
      await gate.promise
      return codes.includes(fileName) ? Response.json({ code: fileName }, { status: 409 }) : init('winner')
    }
    chunkPaths.push(path)
    return complete()
  })
  const files = [...codes, 'winner'].map(name => testFile(['same contents'], name))
  const work = upload.uploadFiles(uploadOptions(files))
  await until(() => inits.length === files.length)
  gate.resolve()
  await work

  assert.equal(upload.progress.status, 'partial')
  assert.equal(upload.commits, 1)
  assert.deepEqual(upload.progress.files.map(({ status, errorCode, canRetry }) => [status, errorCode, canRetry]), [
    ['error', 'DUPLICATE_FILE', false],
    ['error', 'UPLOAD_IN_PROGRESS', false],
    ['done', undefined, undefined],
  ])
  assert.ok(upload.snapshots.every(snapshot => snapshot.files.every(file => file.status !== 'retrying')))
  await upload.retryFailedUpload(0)
  await upload.retryFailedUploads()
  assert.deepEqual(inits, [...codes, 'winner'])
  assert.deepEqual(chunkPaths, ['/uploads/resumable/ack/winner'])
})

test('closing finished uploads resets the history and progress for the next batch', async () => {
  const upload = setup()
  mockDirectFetch((url, options) =>
    pathOf(url).endsWith('/init') ? init(JSON.parse(options.body).fileName) : complete())
  await upload.uploadFiles(uploadOptions([testFile(['a'], 'first')]))
  assert.equal(upload.progress.status, 'done')
  upload.dismissUploadProgress()
  assert.equal(upload.progress.open, false)
  assert.equal(upload.progress.files.length, 0)
  const next = upload.uploadFiles(uploadOptions([testFile(['b'], 'second')]))
  assert.equal(upload.progress.open, true)
  assert.equal(upload.progress.percent, 0)
  assert.deepEqual(upload.progress.files.map(file => file.name), ['second'])
  await next
  assert.equal(upload.progress.status, 'done')
})

test('uploads append with stable indexes, bounded concurrency, queued cancel and incremental commits', async () => {
  const upload = setup()
  const starts = []
  const transfers = new Map()
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init(JSON.parse(options.body).fileName)
    const id = path.split('/').at(-1)
    assert.ok(path.includes('/ack/'))
    starts.push(id)
    const gate = deferred()
    transfers.set(id, gate)
    return gate.promise
  })
  const files = ['a', 'b', 'c', 'd'].map(name => testFile([name], name))
  const first = upload.uploadFiles(uploadOptions(files))
  await until(() => starts.length === 3)
  assert.equal(upload.hasPendingUploads(), true)
  assert.deepEqual(upload.progress.files.map(file => file.queued), [false, false, false, true])
  upload.dismissUploadProgress()
  assert.equal(upload.progress.open, false)
  const appended = upload.uploadFiles(uploadOptions([testFile(['e'], 'e')], { folderId: 'other-folder' }))
  assert.equal(upload.progress.open, true)
  assert.deepEqual(upload.progress.files.map(file => file.name), ['a', 'b', 'c', 'd', 'e'])
  await upload.cancelUpload(3)
  assert.equal(upload.progress.files[3].status, 'canceled')
  assert.equal(starts.length, 3)
  transfers.get('a').resolve(complete())
  await until(() => starts.includes('e'))
  assert.equal(upload.commits, 1) // Refresh is not deferred until the batch finishes.
  assert.equal(starts.includes('d'), false)
  for (const name of ['b', 'c', 'e']) transfers.get(name).resolve(complete())
  await Promise.all([first, appended])
  assert.deepEqual(upload.progress.files.map(file => file.status), ['done', 'done', 'done', 'canceled', 'done'])
  assert.equal(upload.commits, 4)
  assert.equal(upload.hasPendingUploads(), false)
  assert.equal(upload.progress.status, 'partial')
})

test('rapid byte samples coalesce without mutating published file or batch snapshots', async () => {
  jest.useFakeTimers()
  onTestFinished(() => jest.useRealTimers())
  const upload = setup()
  const thirdPart = deferred()
  const release = deferred()
  mockDirectFetch((url, options) => {
    if (pathOf(url).endsWith('/init')) return init('coalesced', 's3', 2)
    const { offset } = JSON.parse(options.body)
    return offset < 4 ? uploading(offset + 2) : complete()
  }, async (_options, { offset }) => {
    if (offset === 4) {
      thirdPart.resolve()
      await release.promise
    }
    return new Response(null, { status: 200 })
  })
  const work = upload.uploadFiles(uploadOptions([testFile(['abcdef'], 'x')]))
  await thirdPart.promise
  const previous = upload.progress
  const publications = upload.snapshots.length
  assert.equal(previous.percent, 0)
  await jest.advanceTimersByTimeAsync(125)
  assert.equal(upload.snapshots.length, publications + 1)
  assert.equal(upload.progress.percent, 67)
  assert.equal(upload.progress.files[0].percent, 67)
  assert.equal(previous.percent, 0)
  assert.equal(previous.files[0].percent, 0)
  release.resolve()
  await work
  assert.equal(upload.progress.percent, 100)
})

test('cancel during init drains its response and deletes the newly created session', async () => {
  const upload = setup()
  const gate = deferred()
  const calls = []
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    calls.push([options.method, path])
    return path.endsWith('/init') ? gate.promise : canceled()
  })
  const work = upload.uploadFiles(uploadOptions([testFile(['x'], 'x')]))
  assert.equal(upload.progress.files[0].canCancel, true)
  await upload.cancelUpload(0)
  assert.equal(upload.progress.files[0].status, 'canceling')
  gate.resolve(init('late-init'))
  await work
  assert.equal(upload.progress.files[0].status, 'canceled')
  assert.deepEqual(calls, [['POST', '/uploads/resumable/init'], ['DELETE', '/uploads/resumable/late-init']])
})

test('cancel interrupts transient backoff without starting another init', async () => {
  const upload = setup()
  let inits = 0
  mockDirectFetch(() => { inits++; return rejected(429) })
  const work = upload.uploadFiles(uploadOptions([testFile(['x'], 'x')]))
  await until(() => upload.progress.files[0].status === 'retrying')
  await upload.cancelUpload(0)
  await work
  assert.equal(inits, 1)
  assert.equal(upload.progress.files[0].status, 'canceled')
})

test('transient retries are bounded and never run earlier than a long Retry-After', async () => {
  const upload = setup()
  let inits = 0
  mockDirectFetch(() => {
    inits++
    return Response.json({ message: 'Wait' }, { status: 429, headers: { 'Retry-After': '60' } })
  })
  await upload.uploadFiles(uploadOptions([testFile(['x'], 'x')]))
  assert.equal(inits, 1)
  assert.equal(upload.progress.status, 'error')
})

test('automatic and manual retries reuse the init key, and keyed replays reconcile even a final offset', async () => {
  const upload = setup()
  const inits = []
  const calls = []
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    calls.push(path)
    if (path.endsWith('/init')) {
      inits.push(JSON.parse(options.body))
      if (inits.length === 1) return Response.json({ code: 'UPLOAD_SESSION_BUSY' }, { status: 409 })
      if (inits.length === 2) return Response.json({}, { status: 503, headers: { 'Retry-After': '60' } })
      return Response.json({ sessionId: 'replayed', provider: 's3', partSize: 4, offset: 6 })
    }
    assert.equal(path, '/uploads/resumable/status/replayed')
    return complete()
  }, () => assert.fail('A completed replay must not send a PUT'))
  await upload.uploadFiles(uploadOptions([testFile(['abcdef'], 'x')]))
  assert.equal(upload.progress.status, 'error')
  await upload.retryFailedUpload(0)
  assert.equal(upload.progress.status, 'done')
  assert.deepEqual(inits, [inits[0], inits[0], inits[0]])
  assert.deepEqual(calls, [...Array(3).fill('/uploads/resumable/init'), '/uploads/resumable/status/replayed'])
})

test('canceling an uncertain init uses keyed cleanup and cannot treat a missing request as canceled', async () => {
  jest.useFakeTimers()
  onTestFinished(() => jest.useRealTimers())
  const upload = setup()
  let key, initSignal
  let deletes = 0
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) {
      key = JSON.parse(options.body).requestId
      initSignal = options.signal
      return new Promise(() => {})
    }
    assert.equal(path, `/uploads/resumable/request/${key}`)
    assert.equal(options.method, 'DELETE')
    return ++deletes === 1 ? Response.json({ code: 'UPLOAD_REQUEST_NOT_FOUND' }, { status: 404 }) : canceled()
  })
  const work = upload.uploadFiles(uploadOptions([testFile(['x'], 'x')]))
  await upload.cancelUpload(0)
  assert.equal(initSignal.aborted, false) // Init drains before keyed cleanup.
  assert.equal(deletes, 0)
  await jest.advanceTimersByTimeAsync(60_000)
  await work
  assert.equal(initSignal.aborted, true)
  assert.equal(upload.progress.files[0].status, 'cancel_failed')
  await upload.retryFailedUpload(0)
  assert.equal(upload.progress.files[0].status, 'canceled')
  assert.equal(deletes, 2)
})

test('active cancellation aborts the request and retries a busy DELETE', async () => {
  const upload = setup()
  const started = deferred()
  const calls = []
  let deletes = 0
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    calls.push([options.method, path])
    if (path.endsWith('/init')) return init('cancel')
    if (options.method === 'DELETE') return ++deletes === 1 ? rejected(409) : canceled()
    assert.fail('A cancelled part must not be acknowledged')
  }, options => {
    calls.push([options.method, '/object'])
    started.resolve()
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
  })
  const work = upload.uploadFiles(uploadOptions([testFile(['abc'], 'abc')]))
  await started.promise
  await Promise.all([upload.cancelUpload(0), upload.cancelUpload(0)])
  assert.equal(upload.progress.files[0].status, 'canceling')
  assert.equal(upload.hasPendingUploads(), true)
  await work
  assert.equal(upload.progress.status, 'canceled')
  assert.equal(upload.hasPendingUploads(), false)
  assert.equal(deletes, 2)
  assert.deepEqual(calls.map(call => call[0]), ['POST', 'PUT', 'DELETE', 'DELETE'])
})

test('a final completion wins both an in-flight cancel and a completed DELETE response', async () => {
  for (const viaDelete of [false, true]) {
    const upload = setup()
    const started = deferred()
    const gate = deferred()
    let deletes = 0
    const fetch = mockDirectFetch((url, options) => {
      if (pathOf(url).endsWith('/init')) return init('race')
      if (options.method === 'DELETE') { deletes++; return complete() }
      started.resolve()
      if (!viaDelete) return gate.promise // Simulate an already-received response.
      return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
    })
    const work = upload.uploadFiles(uploadOptions([testFile(['x'], 'x')]))
    await started.promise
    await upload.cancelUpload(0)
    gate.resolve(complete())
    await work
    assert.equal(upload.progress.files[0].status, 'done')
    assert.equal(upload.commits, 1)
    assert.equal(deletes, viaDelete ? 1 : 0)
    fetch.mockRestore()
  }
})

test('failed cancellation is retried as DELETE, never as a resumed upload', async () => {
  const upload = setup()
  const started = deferred()
  let puts = 0
  let deletes = 0
  mockDirectFetch((url, options) => {
    if (pathOf(url).endsWith('/init')) return init('cancel-retry')
    if (options.method === 'DELETE') return ++deletes === 1 ? new Response(null, { status: 204 }) : canceled()
    puts++
    started.resolve()
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
  })
  const work = upload.uploadFiles(uploadOptions([testFile(['x'], 'x')]))
  await started.promise
  await upload.cancelUpload(0)
  await work
  assert.equal(upload.progress.files[0].status, 'cancel_failed')
  assert.equal(upload.progress.files[0].canCancel, true)
  assert.equal(upload.hasPendingUploads(), false)
  await upload.retryFailedUploads()
  assert.equal(upload.progress.files[0].status, 'canceled')
  assert.equal(deletes, 2)
  assert.equal(puts, 1)
})

test('durably pending cancellation releases the checkpoint and can be checked later', async () => {
  const upload = setup()
  const started = deferred()
  let puts = 0
  let deletes = 0
  let finalized = false
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init('pending', 's3', S3_PART)
    if (options.method === 'DELETE') {
      deletes++
      return finalized ? complete() : Response.json(
        { code: 'UPLOAD_CANCEL_PENDING', message: 'Cleanup scheduled' },
        { status: 409, headers: { 'Retry-After': '1' } },
      )
    }
    puts++
    started.resolve()
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
  })
  const work = upload.uploadFiles(uploadOptions([largeFile()]))
  await started.promise
  await until(() => checkpointRecords().length === 1)
  await upload.cancelUpload(0)
  await work
  assert.equal(deletes, 1) // A durable pending result is not a transient busy response.
  assert.equal(upload.progress.files[0].status, 'cancel_pending')
  assert.equal(upload.progress.status, 'cancel_pending')
  assert.equal(upload.progress.files[0].canCancel, true)
  assert.equal(upload.hasPendingUploads(), false)
  assert.deepEqual(checkpointRecords(), [])
  await upload.cancelAllUploads() // Logout must not wait on a durable cleanup intent.
  assert.equal(deletes, 1)
  finalized = true
  await upload.cancelUpload(0)
  assert.equal(upload.progress.files[0].status, 'done')
  assert.equal(upload.commits, 1)
  assert.equal(deletes, 2)
  assert.equal(puts, 1)
})

test('discarding a saved session with durable cleanup removes it and updates its failed row', async () => {
  const upload = setup()
  let deletes = 0
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init('saved-pending', 's3', S3_PART)
    if (options.method === 'DELETE') {
      return ++deletes === 1
        ? Response.json({ code: 'UPLOAD_CANCEL_PENDING', message: 'Cleanup scheduled' }, { status: 409 })
        : canceled()
    }
    if (path.includes('/status/')) return uploading('0', S3_PART)
    return rejected()
  })
  await upload.uploadFiles(uploadOptions([largeFile()]))
  assert.equal(upload.progress.files[0].status, 'error')
  assert.equal(upload.getSavedUploadCount(), 1)
  assert.equal(await upload.discardSavedUploads(), true)
  assert.equal(upload.progress.files[0].status, 'cancel_pending')
  assert.equal(upload.hasPendingUploads(), false)
  assert.deepEqual(checkpointRecords(), [])
  await upload.cancelUpload(0)
  assert.equal(upload.progress.files[0].status, 'canceled')
  assert.equal(deletes, 2)
})

test('a pending cancellation discovered while resuming never replays the session', async () => {
  const file = largeFile()
  let seed = true
  let puts = 0
  let reads = 0
  mockDirectFetch(url => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init('remote-cancel', 's3', S3_PART)
    if (path.includes('/status/')) {
      reads++
      return seed ? uploading('0', S3_PART) : Response.json({ code: 'UPLOAD_CANCEL_PENDING', message: 'Cleanup scheduled' }, { status: 409 })
    }
    puts++
    return rejected()
  })
  await setup().uploadFiles(uploadOptions([file]))
  assert.equal(checkpointRecords().length, 1)
  seed = false
  const resumed = setup()
  await resumed.uploadFiles(uploadOptions([file]))
  assert.equal(resumed.progress.files[0].status, 'cancel_pending')
  assert.equal(resumed.hasPendingUploads(), false)
  assert.equal(reads, 2)
  assert.equal(puts, 1)
  assert.deepEqual(checkpointRecords(), [])
})

test('cancel all stops active and queued work without starting queued files', async () => {
  const upload = setup()
  let inits = 0
  let started = 0
  mockDirectFetch((url, options) => {
    if (pathOf(url).endsWith('/init')) return init(`s${++inits}`)
    if (options.method === 'DELETE') return canceled()
    assert.fail('A canceled part cannot be acknowledged')
  }, options => {
    started++
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
  })
  const work = upload.uploadFiles(uploadOptions(Array.from({ length: 7 }, (_, n) => testFile(['x'], String(n)))))
  await until(() => started === 3 && inits === 3 && upload.progress.files.slice(0, 3).every(file => file.status === 'uploading'))
  await upload.cancelAllUploads()
  await work
  assert.equal(inits, 3)
  assert.deepEqual(upload.progress.files.map(file => file.status), Array(7).fill('canceled'))
})

test('cancel all waits for already-canceling work and server cleanup', async () => {
  const upload = setup()
  const started = deferred()
  const deletion = deferred()
  let deleteStarted = false
  mockDirectFetch((url, options) => {
    if (pathOf(url).endsWith('/init')) return init('logout')
    if (options.method === 'DELETE') { deleteStarted = true; return deletion.promise }
    started.resolve()
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
  })
  const work = upload.uploadFiles(uploadOptions([testFile(['x'], 'x')]))
  await started.promise
  await upload.cancelUpload(0)
  let settled = false
  const all = upload.cancelAllUploads().then(() => { settled = true })
  await until(() => deleteStarted)
  assert.equal(settled, false)
  deletion.resolve(canceled())
  await all
  await work
  assert.equal(upload.progress.files[0].status, 'canceled')
  assert.equal(upload.hasPendingUploads(), false)
})

test('cancel all bounds an unresponsive init without starting another request', async () => {
  jest.useFakeTimers()
  onTestFinished(() => jest.useRealTimers())
  const upload = setup()
  const gate = deferred()
  let calls = 0
  mockDirectFetch((url, options) => {
    calls++
    return pathOf(url).endsWith('/init') ? gate.promise : canceled()
  })
  const work = upload.uploadFiles(uploadOptions([testFile(['x'], 'x')]))
  const all = upload.cancelAllUploads()
  await jest.advanceTimersByTimeAsync(10000)
  await all
  assert.equal(calls, 1)
  assert.equal(upload.progress.files[0].status, 'canceling')
  gate.resolve(init('late'))
  await work
  assert.equal(upload.progress.files[0].status, 'canceled')
})

test('multipart checkpoints bind content identity and destination, ignore tampering, and resume by server offset', async () => {
  const file = largeFile()
  const paths = []
  let mode = 'first'
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    paths.push(path)
    if (path.endsWith('/init')) return mode === 'first' ? init('saved', 's3', S3_PART) : rejected()
    if (path.includes('/status/')) return mode === 'resume' ? uploading(String(2 * S3_PART), S3_PART) : uploading('0', S3_PART)
    if (mode === 'resume') {
      assert.equal(JSON.parse(options.body).offset, 2 * S3_PART)
      assert.equal(JSON.parse(options.body).bytes, file.size - 2 * S3_PART)
      return complete()
    }
    return rejected()
  })
  const first = setup()
  const destination = { folderId: 'folder', targetAccountId: 'target' }
  await first.uploadFiles(uploadOptions([file], destination))
  assert.equal(first.progress.status, 'error')
  assert.equal(first.getSavedUploadCount(), 1)
  const [[key, raw]] = checkpointRecords()
  const [checkpoint] = JSON.parse(raw)
  assert.deepEqual(Object.keys(checkpoint).sort(), ['expiresAt', 'fingerprint', 'partSize', 'requestId', 'sessionId'])
  assert.match(checkpoint.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  const { sha256, allowDuplicate } = fileIdentities.get(file)
  assert.equal(checkpoint.fingerprint, createHash('sha256').update(JSON.stringify([
    'test-user', 'folder', 'target', file.name, 'image/avif', file.size, sha256, allowDuplicate,
  ])).digest('hex'))
  for (const secret of [file.name, 'folder', 'target', 'initial', 'refresh', sha256]) assert.equal(`${key}${raw}`.includes(secret), false)
  const clock = spyOn(Date, 'now').mockImplementation(() => checkpoint.expiresAt + 1)
  assert.equal(first.getSavedUploadCount(), 0)
  clock.mockRestore()

  mode = 'mismatch'
  paths.length = 0
  await setup().uploadFiles(uploadOptions([largeFile('bad')], destination))
  await setup().uploadFiles(uploadOptions([file], { ...destination, folderId: 'other' }))
  await setup().uploadFiles(uploadOptions([file], { ...destination, targetAccountId: 'other' }))
  setAuthSession({ accessToken: 'other', sessionId: 'other-refresh', user: { id: 'other-user' } })
  await setup().uploadFiles(uploadOptions([file], destination))
  setAuthSession({ accessToken: 'initial', sessionId: 'refresh', user: { id: 'test-user' } })

  const altered = `${checkpoint.fingerprint[0] === 'a' ? 'b' : 'a'}${checkpoint.fingerprint.slice(1)}`
  storage.set(key, JSON.stringify([{ ...checkpoint, fingerprint: altered }]))
  await setup().uploadFiles(uploadOptions([file], destination))
  storage.set(key, JSON.stringify([{ ...checkpoint, partSize: 0 }]))
  await setup().uploadFiles(uploadOptions([file], destination))
  assert.deepEqual(paths, Array(6).fill('/uploads/resumable/init'))
  storage.set(key, JSON.stringify([{ ...checkpoint, partSize: file.size }]))
  const tampered = setup()
  await tampered.uploadFiles(uploadOptions([file], destination))
  assert.equal(tampered.progress.status, 'error')
  assert.deepEqual(paths.splice(6), ['/uploads/resumable/status/saved'])
  storage.set(key, raw)

  mode = 'resume'
  const resumed = setup()
  await resumed.uploadFiles(uploadOptions([largeFile('end', 6)], destination))
  assert.equal(resumed.progress.status, 'done')
  assert.ok(resumed.snapshots.some(snapshot => snapshot.percent === 99))
  assert.equal(resumed.commits, 1)
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(paths.slice(6), ['/uploads/resumable/status/saved', '/uploads/resumable/ack/saved'])
})

test('multipart restore reuses a session only for the same upload identity and duplicate decision', async () => {
  const file = largeFile()
  const identity = { ...fileIdentities.get(file), allowDuplicate: true }
  const options = { files: [file], folderId: null, identities: [identity] }
  const paths = []
  const inits = []
  let resume = false
  mockDirectFetch((url, request) => {
    const path = pathOf(url)
    paths.push(path)
    if (path.endsWith('/init')) {
      const { sha256, allowDuplicate } = JSON.parse(request.body)
      inits.push({ sha256, allowDuplicate })
      return inits.length === 1 ? init('identity-saved', 's3', S3_PART) : rejected()
    }
    if (path.includes('/status/')) return uploading(resume ? String(2 * S3_PART) : '0', S3_PART)
    return resume ? complete() : rejected()
  })

  const first = setup()
  await first.uploadFiles(options)
  assert.equal(first.getSavedUploadCount(), 1)

  const changed = { ...identity, allowDuplicate: false }
  const mismatch = setup()
  await mismatch.uploadFiles({ ...options, identities: [changed] })
  assert.equal(mismatch.progress.status, 'error')
  assert.equal(mismatch.getSavedUploadCount(), 1)

  resume = true
  paths.length = 0
  const resumed = setup()
  await resumed.uploadFiles(options)
  assert.equal(resumed.progress.status, 'done')
  assert.equal(resumed.getSavedUploadCount(), 0)
  assert.deepEqual(inits, [identity, changed])
  assert.deepEqual(paths, ['/uploads/resumable/status/identity-saved', '/uploads/resumable/ack/identity-saved'])
})

test('invalid multipart status cannot cause another PUT', async () => {
  const file = largeFile()
  let statusReads = 0
  let puts = 0
  mockDirectFetch(url => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init('unaligned', 's3', S3_PART)
    if (path.includes('/status/')) return uploading(String(++statusReads === 1 ? 0 : S3_PART + 1), S3_PART)
    puts++
    return rejected()
  })
  await setup().uploadFiles(uploadOptions([file]))
  const restarted = setup()
  await restarted.uploadFiles(uploadOptions([file]))
  assert.equal(restarted.progress.status, 'error')
  assert.equal(restarted.getSavedUploadCount(), 1)
  assert.equal(puts, 1)
  assert.equal(statusReads, 2)
})

test('a saved upload can be discarded without the original file, and retained on failure', async () => {
  const original = setup()
  let deletes = 0
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init('discard', 's3', S3_PART)
    if (options.method === 'DELETE') return ++deletes === 1 ? rejected() : canceled()
    if (path.includes('/status/')) return uploading('0', S3_PART)
    return rejected()
  })
  await original.uploadFiles(uploadOptions([largeFile()]))
  const restarted = setup()
  assert.equal(restarted.getSavedUploadCount(), 1)
  assert.equal(await restarted.discardSavedUploads(), false)
  assert.equal(restarted.getSavedUploadCount(), 1)
  assert.equal(await restarted.discardSavedUploads(), true)
  assert.equal(restarted.getSavedUploadCount(), 0)
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(initRequestRecords(), [])
})

test('Web Locks serialize a shared saved session and prevent cross-tab discard', async () => {
  const file = largeFile()
  let mode = 'seed'
  let statusReads = 0
  let puts = 0
  let deletes = 0
  let serverCompleted = false
  const firstPart = deferred()
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init('shared', 's3', S3_PART)
    if (options.method === 'DELETE') { deletes++; return canceled() }
    if (path.includes('/status/')) {
      statusReads++
      return serverCompleted ? complete() : uploading('0', S3_PART)
    }
    puts++
    return mode === 'seed' ? rejected() : firstPart.promise
  })
  await setup().uploadFiles(uploadOptions([file]))
  assert.equal(checkpointRecords().length, 1)
  mode = 'resume'
  statusReads = 0
  puts = 0

  const requests = []
  const tails = new Map()
  const locks = {
    request(name, options, callback) {
      requests.push([name, options])
      if (options.ifAvailable && tails.has(name)) return Promise.resolve(callback(null))
      const previous = tails.get(name) ?? Promise.resolve()
      const running = previous.then(() => {
        if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        return callback({ name })
      })
      const tail = running.then(() => {}, () => {})
      tails.set(name, tail)
      void tail.then(() => { if (tails.get(name) === tail) tails.delete(name) })
      return running
    },
  }
  const old = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks } })
  onTestFinished(() => old ? Object.defineProperty(globalThis, 'navigator', old) : delete globalThis.navigator)

  const one = setup()
  const two = setup()
  const first = one.uploadFiles(uploadOptions([file]))
  await until(() => puts === 1)
  const second = two.uploadFiles(uploadOptions([file]))
  await until(() => requests.filter(([name, options]) => name.includes('upload-session:') && !options.ifAvailable).length === 2)
  assert.equal(statusReads, 1)
  assert.equal(puts, 1)
  assert.equal(await setup().discardSavedUploads(), false)
  assert.equal(deletes, 0)
  assert.ok(requests.some(([name, options]) => name.includes('upload-session:') && options.ifAvailable))

  serverCompleted = true
  firstPart.resolve(complete())
  await Promise.all([first, second])
  assert.equal(one.progress.status, 'done')
  assert.equal(two.progress.status, 'done')
  assert.equal(puts, 1)
  assert.equal(statusReads, 2)
  assert.deepEqual(checkpointRecords(), [])
})

test('checkpoint precedes the first part and hashing never reads the entire file', async () => {
  const upload = setup()
  const file = largeFile()
  const slice = file.slice.bind(file)
  const slices = spyOn(file, 'slice').mockImplementation((...args) => {
    assert.equal(checkpointRecords().length, 1)
    assert.ok(args[1] - args[0] <= S3_PART)
    return slice(...args)
  })
  const reads = spyOn(file, 'arrayBuffer').mockImplementation(() => { throw new Error('Unexpected file read') })
  let puts = 0
  mockDirectFetch(url => {
    if (pathOf(url).endsWith('/init')) return init('fast', 's3', S3_PART)
    assert.equal(checkpointRecords().length, 1)
    const offset = ++puts * S3_PART
    return offset < file.size ? uploading(String(offset), S3_PART) : complete()
  })
  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(puts, 3)
  assert.equal(upload.progress.status, 'done')
  assert.equal(slices.mock.calls.length, puts)
  assert.equal(reads.mock.calls.length, 0)
  assert.deepEqual(checkpointRecords(), [])
})

test('direct PUT progress is weighted by size and exposes speed while waiting for acknowledgement', async () => {
  const upload = setup()
  const requests = new Map()
  const gate = deferred()
  let now = 1000
  spyOn(Date, 'now').mockImplementation(() => now)
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init(JSON.parse(options.body).fileName, 's3', 100)
    const { offset, bytes } = JSON.parse(options.body)
    return offset + bytes === 900 || path.endsWith('/small') ? complete() : uploading(offset + bytes, 100)
  }, async (options, { sessionId, offset }) => {
    if (offset === 0) {
      const pending = deferred()
      requests.set(sessionId, pending)
      await pending.promise
    } else await gate.promise
    return new Response(null, { status: 200 })
  })
  const work = upload.uploadFiles(uploadOptions([testFile([new Uint8Array(100)], 'small'), testFile([new Uint8Array(900)], 'large')]))
  await until(() => requests.size === 2)
  now = 1100
  requests.get('small').resolve()
  requests.get('large').resolve()
  await until(() => upload.commits === 1 && upload.progress.files[1].percent === 11)
  assert.equal(upload.progress.percent, 20)
  assert.ok(upload.snapshots.some(snapshot => snapshot.files[0].status === 'finalizing' && snapshot.files[0].percent === 99))
  assert.ok(upload.snapshots.some(snapshot => snapshot.files[1].bytesPerSecond === 1000))
  assert.equal(upload.hasPendingUploads(), true)
  gate.resolve()
  await work
  assert.equal(upload.progress.percent, 100)
  assert.equal(upload.progress.files[1].bytesPerSecond, undefined)
  assert.equal(upload.commits, 2)
})

test('owner changes abort active work, drop the old queue, and cannot issue requests with the new owner', async () => {
  const upload = setup()
  const gate = deferred()
  const calls = []
  mockDirectFetch((url, options) => {
    calls.push([pathOf(url), options.headers.get('Authorization')])
    if (pathOf(url).endsWith('/init')) {
      return JSON.parse(options.body).fileName === 'old' ? gate.promise : init('new')
    }
    return complete()
  })
  const old = upload.uploadFiles(uploadOptions([testFile(['x'], 'old')]))
  assert.equal(upload.hasPendingUploads(), true)
  setAuthSession({ accessToken: 'new-token', sessionId: 'new-refresh', user: { id: 'new-user' } })
  await old
  assert.equal(upload.hasPendingUploads(), false)
  assert.deepEqual(upload.progress.files, [])
  gate.resolve(init('old-session'))
  await new Promise(resolve => setImmediate(resolve))
  await upload.uploadFiles(uploadOptions([testFile(['x'], 'new')]))
  assert.deepEqual(upload.progress.files.map(file => file.name), ['new'])
  assert.equal(upload.commits, 1)
  assert.deepEqual(calls, [
    ['/uploads/resumable/init', 'Bearer initial'], ['/uploads/resumable/init', 'Bearer new-token'],
    ['/uploads/resumable/ack/new', 'Bearer new-token'],
  ])
})

test('invalid and non-advancing chunk responses fail rather than hanging', async () => {
  for (const offset of ['0', '4', '-1', 'NaN', undefined]) {
    const upload = setup()
    const fetch = mockDirectFetch(url => pathOf(url).endsWith('/init') ? init('invalid') : uploading(offset))
    await upload.uploadFiles(uploadOptions([testFile(['test'], 'file-' + String(offset))]))
    assert.equal(upload.progress.status, 'error')
    assert.equal(upload.commits, 0)
    assert.equal(fetch.mock.calls.length, 4)
    fetch.mockRestore()
  }
})


test('expired sessions are removed and only explicit retry starts a fresh upload', async () => {
  const upload = setup()
  let inits = 0
  mockDirectFetch(url => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init(`session-${++inits}`, 's3', S3_PART)
    if (path.includes('/status/')) return rejected(410)
    return inits === 1 ? rejected(503) : complete()
  })
  await upload.uploadFiles(uploadOptions([largeFile()]))
  assert.equal(upload.progress.status, 'error')
  assert.equal(upload.getSavedUploadCount(), 0)
  assert.equal(inits, 1)
  await upload.retryFailedUpload(0)
  assert.equal(inits, 2)
  assert.equal(upload.progress.status, 'done')
})

test('persisted init request key is stored before the response, replayed after reload, and cleaned at completion', async () => {
  const file = testFile(['persisted'], 'persisted.txt')
  let mode = 'lost'
  const initBodies = []
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) {
      const body = JSON.parse(options.body)
      initBodies.push(body)
      const records = initRequestRecords()
      assert.equal(records.length, 1)
      const [saved] = JSON.parse(records[0][1])
      assert.equal(saved.requestId, body.requestId)
      assert.equal(saved.fingerprint.length, 64)
      if (mode === 'lost') throw new TypeError('Init response lost')
      return init('recovered-init', 's3', S3_PART)
    }
    if (path.includes('/ack/')) return complete()
    assert.fail(`unexpected ${path}`)
  })
  const first = setup()
  await first.uploadFiles(uploadOptions([file], { folderId: 'folder', targetAccountId: 'storage' }))
  assert.equal(first.progress.files[0].status, 'error')
  assert.equal(new Set(initBodies.map(body => body.requestId)).size, 1)
  const requestId = initBodies[0].requestId
  const [[key, raw]] = initRequestRecords()
  assert.equal(`${key}${raw}`.includes(file.name), false)
  assert.deepEqual(Object.keys(JSON.parse(raw)[0]).sort(), ['expiresAt', 'fingerprint', 'requestId'])
  mode = 'ready'
  initBodies.length = 0
  const reloaded = setup()
  await reloaded.uploadFiles(uploadOptions([file], { folderId: 'folder', targetAccountId: 'storage' }))
  assert.equal(reloaded.progress.status, 'done')
  assert.equal(reloaded.commits, 1)
  assert.equal(initBodies.length, 1)
  assert.equal(initBodies[0].requestId, requestId)
  assert.equal(initBodies[0].allowDuplicate, false)
  assert.deepEqual(initRequestRecords(), [])
})

test('persisted init key stays scoped to owner and duplicate consent', async () => {
  const file = testFile(['scope'], 'scope.txt')
  const identity = { ...fileIdentities.get(file), allowDuplicate: false }
  const bodies = []
  mockDirectFetch((url, options) => {
    assert.ok(pathOf(url).endsWith('/init'))
    const body = JSON.parse(options.body)
    bodies.push({ id: body.requestId, allowDuplicate: body.allowDuplicate })
    return rejected(400)
  })
  const run = async (nextIdentity) => {
    bodies.length = 0
    await setup().uploadFiles({ files: [file], identities: [nextIdentity], folderId: null })
    assert.equal(new Set(bodies.map(entry => entry.id)).size, 1)
    return bodies[0]
  }
  const original = await run(identity)
  assert.equal(original.allowDuplicate, false)
  assert.equal((await run(identity)).id, original.id)
  const consent = await run({ ...identity, allowDuplicate: true })
  assert.notEqual(consent.id, original.id)
  assert.equal(consent.allowDuplicate, true)
  setAuthSession({ accessToken: 'other', sessionId: 'other-refresh', user: { id: 'other-user' } })
  const otherOwner = await run(identity)
  assert.notEqual(otherOwner.id, original.id)
  assert.equal(otherOwner.allowDuplicate, false)
  setAuthSession({ accessToken: 'initial', sessionId: 'refresh', user: { id: 'test-user' } })
  const replay = await run(identity)
  assert.equal(replay.id, original.id)
  assert.equal(replay.allowDuplicate, false)
})

test('ambiguous PUT reconciles status and replays the same part without starting a new session', async () => {
  const file = largeFile('put')
  let inits = 0
  let puts = 0
  const putOffsets = []
  let statusReads = 0
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) { inits++; return init('put-session', 's3', S3_PART) }
    if (path.includes('/status/')) { statusReads++; return uploading(String(2 * S3_PART), S3_PART) }
    const { offset, bytes } = JSON.parse(options.body)
    return offset + bytes >= file.size ? complete() : uploading(String(offset + bytes), S3_PART)
  }, (options, descriptor) => {
    puts++
    putOffsets.push(descriptor.offset)
    if (puts === 3) throw new TypeError('Lost PUT response')
    return new Response(null, { status: 200 })
  })
  const upload = setup()
  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.equal(inits, 1)
  assert.equal(statusReads, 1)
  assert.equal(puts, 4)
  assert.deepEqual(putOffsets, [0, S3_PART, 2 * S3_PART, 2 * S3_PART])
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(initRequestRecords(), [])
})

test('lost final acknowledgement reconciles a stale final offset and replays completion in the same session', async () => {
  const file = largeFile('ack')
  let inits = 0
  let finalAcks = 0
  let statusReads = 0
  const putOffsets = []
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) { inits++; return init('final-session', 's3', S3_PART) }
    if (path.includes('/status/')) { statusReads++; return uploading(String(2 * S3_PART), S3_PART) }
    const { offset, bytes } = JSON.parse(options.body)
    if (offset + bytes < file.size) return uploading(String(offset + bytes), S3_PART)
    finalAcks++
    if (finalAcks === 1) throw new TypeError('Lost final acknowledgement')
    return complete()
  }, (options, descriptor) => {
    putOffsets.push(descriptor.offset)
    return new Response(null, { status: 200 })
  })
  const upload = setup()
  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.equal(inits, 1)
  assert.equal(finalAcks, 2)
  assert.equal(statusReads, 1)
  assert.deepEqual(putOffsets, [0, S3_PART, 2 * S3_PART], 'the confirmed final PUT is not resent for an ACK-only replay')
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(initRequestRecords(), [])
})

test('busy final status keeps the checkpoint and only explicit retry resumes the same session', async () => {
  const file = largeFile('busy')
  let inits = 0
  let recovered = false
  let statusReads = 0
  const busy = () => Response.json({ code: 'UPLOAD_SESSION_BUSY', message: 'A request is already working on this upload.' }, { status: 409 })
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) { inits++; return init('busy-session', 's3', S3_PART) }
    if (path.includes('/status/')) {
      statusReads++
      return recovered ? uploading(String(2 * S3_PART), S3_PART) : busy()
    }
    const { offset, bytes } = JSON.parse(options.body)
    if (offset + bytes < file.size) return uploading(String(offset + bytes), S3_PART)
    return recovered ? complete() : busy()
  })
  const upload = setup()
  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(upload.progress.files[0].status, 'error')
  assert.equal(inits, 1)
  assert.equal(checkpointRecords().length, 1)
  assert.equal(initRequestRecords().length, 1)
  assert.ok(statusReads > 1)
  recovered = true
  await upload.retryFailedUpload(0)
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.equal(inits, 1)
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(initRequestRecords(), [])
})

test('expired session response rotates the persisted init key and starts fresh only on explicit retry', async () => {
  const file = testFile(['expire'], 'expire.txt')
  let inits = 0
  const received = []
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) {
      inits++
      received.push(JSON.parse(options.body).requestId)
      if (inits === 1) return init('expired-1', 's3', S3_PART)
      return init('expired-2', 's3', S3_PART)
    }
    if (path.includes('/status/')) return rejected(410)
    return inits === 1 ? rejected(503) : complete()
  })
  const upload = setup()
  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(upload.progress.files[0].status, 'error')
  assert.equal(inits, 1)
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(initRequestRecords(), [])
  await upload.retryFailedUpload(0)
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.equal(inits, 2)
  assert.notEqual(received[1], received[0])
  assert.deepEqual(initRequestRecords(), [])
})

test('old completion preserves a newer binding for the same fingerprint', async () => {
  const file = testFile(['old-complete'], 'old-complete.txt')
  const initGate = deferred()
  const putGate = deferred()
  let initCalls = 0
  let oldRequestId
  let newerRequestId
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) {
      initCalls++
      const body = JSON.parse(options.body)
      if (initCalls === 1) { oldRequestId = body.requestId; return initGate.promise }
      if (initCalls === 2) { assert.equal(body.requestId, oldRequestId); return rejected(410) }
      newerRequestId = body.requestId
      return rejected(400)
    }
    if (path.includes('/ack/')) return complete()
    assert.fail(`unexpected ${path}`)
  }, async () => {
    await putGate.promise
    return new Response(null, { status: 200 })
  })
  const oldTab = setup()
  const oldWork = oldTab.uploadFiles(uploadOptions([file]))
  await until(() => initCalls === 1)
  assert.equal(JSON.parse(initRequestRecords()[0][1])[0].requestId, oldRequestId)
  const newTab = setup()
  await newTab.uploadFiles(uploadOptions([file]))
  assert.equal(newTab.progress.files[0].status, 'error')
  assert.deepEqual(initRequestRecords(), [])
  await newTab.retryFailedUpload(0)
  assert.notEqual(newerRequestId, oldRequestId)
  assert.equal(JSON.parse(initRequestRecords()[0][1])[0].requestId, newerRequestId)
  initGate.resolve(init('old-session', 's3', S3_PART))
  putGate.resolve()
  await oldWork
  assert.equal(oldTab.progress.status, 'done')
  assert.equal(oldTab.commits, 1)
  assert.equal(JSON.parse(initRequestRecords()[0][1])[0].requestId, newerRequestId)
})

test('old cancellation preserves a newer binding for the same fingerprint', async () => {
  const file = testFile(['old-cancel'], 'old-cancel.txt')
  const initGate = deferred()
  const putStarted = deferred()
  let initCalls = 0
  let oldRequestId
  let newerRequestId
  let deletes = 0
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) {
      initCalls++
      const body = JSON.parse(options.body)
      if (initCalls === 1) { oldRequestId = body.requestId; return initGate.promise }
      if (initCalls === 2) { assert.equal(body.requestId, oldRequestId); return rejected(410) }
      newerRequestId = body.requestId
      return rejected(400)
    }
    if (options.method === 'DELETE') { deletes++; return canceled() }
    assert.fail(`unexpected ${path}`)
  }, options => {
    putStarted.resolve()
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
  })
  const oldTab = setup()
  const oldWork = oldTab.uploadFiles(uploadOptions([file]))
  await until(() => initCalls === 1)
  const newTab = setup()
  await newTab.uploadFiles(uploadOptions([file]))
  await newTab.retryFailedUpload(0)
  assert.notEqual(newerRequestId, oldRequestId)
  assert.equal(JSON.parse(initRequestRecords()[0][1])[0].requestId, newerRequestId)
  initGate.resolve(init('old-session', 's3', S3_PART))
  await putStarted.promise
  await oldTab.cancelUpload(0)
  await oldWork
  assert.equal(oldTab.progress.files[0].status, 'canceled')
  assert.equal(deletes, 1)
  assert.equal(JSON.parse(initRequestRecords()[0][1])[0].requestId, newerRequestId)
})

test('restoring a checkpoint uses its own request binding instead of a newer concurrent one', async () => {
  const file = largeFile('restore-newer')
  let phase = 'seed'
  mockDirectFetch((url) => {
    const path = pathOf(url)
    if (phase === 'seed') {
      if (path.endsWith('/init')) return init('restore-session', 's3', S3_PART)
      return rejected(400)
    }
    if (path.includes('/status/')) return complete()
    assert.fail(`unexpected ${path}`)
  })
  await setup().uploadFiles(uploadOptions([file]))
  assert.equal(checkpointRecords().length, 1)
  const [[checkpointKey]] = checkpointRecords()
  const [checkpoint] = JSON.parse(storage.get(checkpointKey))
  const newerRequestId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const [[bindingKey, rawBinding]] = initRequestRecords()
  const [binding] = JSON.parse(rawBinding)
  storage.set(bindingKey, JSON.stringify([{ ...binding, requestId: newerRequestId }]))
  phase = 'restore'
  const resumed = setup()
  await resumed.uploadFiles(uploadOptions([file]))
  assert.equal(resumed.progress.status, 'done')
  assert.equal(resumed.commits, 1)
  assert.notEqual(checkpoint.requestId, newerRequestId)
  assert.equal(storage.has(checkpointKey), false)
  assert.equal(JSON.parse(storage.get(bindingKey))[0].requestId, newerRequestId)
})

test('fresh rotation adopts a concurrent binding instead of overwriting it under Web Locks', async () => {
  const lockNames = []
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { request(name, options, callback) { lockNames.push(name); return Promise.resolve(callback({ name })) } },
  } })
  onTestFinished(() => oldNavigator ? Object.defineProperty(globalThis, 'navigator', oldNavigator) : delete globalThis.navigator)
  const file = testFile(['rotate'], 'rotate.txt')
  let inits = 0
  let ackAttempts = 0
  const received = []
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) {
      inits++
      received.push(JSON.parse(options.body).requestId)
      return inits === 1 ? init('old-session', 's3', S3_PART) : rejected(400)
    }
    if (path.includes('/status/')) return rejected(410)
    if (path.includes('/ack/')) return ++ackAttempts === 1 ? rejected(503) : complete()
    assert.fail(`unexpected ${path}`)
  })
  const oldTab = setup()
  await oldTab.uploadFiles(uploadOptions([file]))
  assert.equal(oldTab.progress.files[0].status, 'error')
  assert.deepEqual(initRequestRecords(), [])
  const newTab = setup()
  await newTab.uploadFiles(uploadOptions([file]))
  const newerRequestId = received.at(-1)
  assert.notEqual(newerRequestId, received[0])
  assert.equal(JSON.parse(initRequestRecords()[0][1])[0].requestId, newerRequestId)
  await oldTab.retryFailedUpload(0)
  assert.equal(received.at(-1), newerRequestId)
  assert.equal(JSON.parse(initRequestRecords()[0][1])[0].requestId, newerRequestId)
  assert.ok(lockNames.some(name => name.startsWith('9drive:upload-init-requests:')))
})

test('discarding a checkpoint preserves a newer concurrent binding', async () => {
  const file = largeFile('discard-newer')
  let deletes = []
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init('discard-newer', 's3', S3_PART)
    if (options.method === 'DELETE') { deletes.push(path); return canceled() }
    return rejected()
  })
  await setup().uploadFiles(uploadOptions([file]))
  assert.equal(checkpointRecords().length, 1)
  const [[checkpointKey, rawCheckpoint]] = checkpointRecords()
  const [checkpoint] = JSON.parse(rawCheckpoint)
  const newerRequestId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  assert.notEqual(checkpoint.requestId, newerRequestId)
  const [[bindingKey, rawBinding]] = initRequestRecords()
  const [binding] = JSON.parse(rawBinding)
  storage.set(bindingKey, JSON.stringify([{ ...binding, requestId: newerRequestId }]))
  assert.equal(await setup().discardSavedUploads(), true)
  assert.deepEqual(deletes, ['/uploads/resumable/discard-newer'])
  assert.equal(storage.has(checkpointKey), false)
  assert.equal(JSON.parse(storage.get(bindingKey))[0].requestId, newerRequestId)
})

test('discarding a legacy checkpoint does not guess the binding from sessionId', async () => {
  const sessionId = '11111111-1111-4111-8111-111111111111'
  const file = largeFile('discard-legacy')
  const deletes = []
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init(sessionId, 's3', S3_PART)
    if (options.method === 'DELETE') { deletes.push(path); return canceled() }
    return rejected()
  })
  await setup().uploadFiles(uploadOptions([file]))
  const [[checkpointKey, rawCheckpoint]] = checkpointRecords()
  const [checkpoint] = JSON.parse(rawCheckpoint)
  const legacy = {
    fingerprint: checkpoint.fingerprint, sessionId: checkpoint.sessionId,
    partSize: checkpoint.partSize, expiresAt: checkpoint.expiresAt,
  }
  storage.set(checkpointKey, JSON.stringify([legacy]))
  const [[bindingKey]] = initRequestRecords()
  const [binding] = JSON.parse(storage.get(bindingKey))
  storage.set(bindingKey, JSON.stringify([{ ...binding, requestId: sessionId }]))
  assert.equal(await setup().discardSavedUploads(), true)
  assert.deepEqual(deletes, [`/uploads/resumable/${sessionId}`])
  assert.equal(storage.has(checkpointKey), false)
  assert.equal(JSON.parse(storage.get(bindingKey))[0].requestId, sessionId)
})

test('init request bindings remain bounded per owner', async () => {
  const key = '9drive:upload-init-requests:test-user'
  const seeded = Array.from({ length: 100 }, (_, index) => ({
    fingerprint: (index + 1).toString(16).padStart(64, '0'),
    requestId: `00000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, '0')}`,
    expiresAt: Date.now() + 60_000,
  }))
  storage.set(key, JSON.stringify(seeded))
  let sentId
  mockDirectFetch((url, options) => {
    assert.ok(pathOf(url).endsWith('/init'))
    sentId = JSON.parse(options.body).requestId
    return rejected(400)
  })
  await setup().uploadFiles(uploadOptions([testFile(['bounded'], 'bounded.txt')]))
  const saved = JSON.parse(storage.get(key))
  assert.equal(saved.length, 32)
  assert.equal(saved.at(-1).requestId, sentId)
  assert.equal(saved.some(entry => entry.requestId === seeded[0].requestId), false)
})

test('failed acknowledgement with unchanged status replays ACK with the same body before any data resend', async () => {
  const upload = setup()
  const file = testFile(['abcd', 'efgh', 'ij'], 'ack-only.txt')
  const partSize = 4
  const ackBodies = []
  const events = []
  let lost = false
  let statusReads = 0
  let puts = 0
  let sentBytes = 0
  const fetch = mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) { events.push('init'); return init('ack-only', 's3', partSize) }
    if (path.includes('/status/')) {
      statusReads++
      events.push('status')
      return uploading('0', partSize)
    }
    if (path.includes('/ack/')) {
      ackBodies.push(options.body)
      const { offset, bytes } = JSON.parse(options.body)
      if (offset === 0 && !lost) {
        lost = true
        events.push('ack-lost')
        throw new TypeError('Lost acknowledgement')
      }
      events.push(`ack-${offset}`)
      return offset + bytes >= file.size ? complete() : uploading(String(offset + bytes), partSize)
    }
    assert.fail(`unexpected ${path}`)
  }, (options, descriptor) => {
    puts++
    sentBytes += descriptor.bytes
    return new Response(null, { status: 200 })
  })
  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.equal(statusReads, 1)
  assert.equal(ackBodies.length, 4)
  assert.equal(ackBodies[0], ackBodies[1], 'ACK replay must reuse the exact checksum and body')
  assert.deepEqual(ackBodies.slice(1).map(body => JSON.parse(body).offset), [0, 4, 8])
  assert.equal(puts, 3, 'one PUT per chunk')
  assert.equal(sentBytes, file.size, 'originally sent bytes are counted once')
  const partPosts = fetch.mock.calls.filter(([url]) => String(url).includes('/uploads/resumable/part/'))
  assert.equal(partPosts.length, 3, 'ACK-only replay does not re-sign or resend a part')
  assert.deepEqual(events, ['init', 'ack-lost', 'status', 'ack-0', 'ack-4', 'ack-8'])
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(initRequestRecords(), [])
})

test('ambiguous PUT is not treated as confirmed and only ACK follows a successful PUT', async () => {
  const upload = setup()
  const file = testFile(['abcd'], 'ambiguous-put.txt')
  const events = []
  const ackBodies = []
  let puts = 0
  let statusReads = 0
  let acks = 0
  const fetch = mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) { events.push('init'); return init('put-ambiguous', 's3', 4) }
    if (path.includes('/status/')) { statusReads++; events.push('status'); return uploading('0', 4) }
    if (path.includes('/ack/')) { acks++; events.push('ack'); ackBodies.push(options.body); return complete() }
    assert.fail(`unexpected ${path}`)
  }, (options, descriptor) => {
    puts++
    if (puts === 1) { events.push('put-failed'); throw new TypeError('Lost PUT response') }
    events.push('put-ok')
    assert.equal(descriptor.bytes, 4)
    return new Response(null, { status: 200 })
  })
  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.equal(puts, 2)
  assert.equal(statusReads, 1)
  assert.equal(acks, 1)
  assert.deepEqual(events, ['init', 'put-failed', 'status', 'put-ok', 'ack'])
  const partPosts = fetch.mock.calls.filter(([url]) => String(url).includes('/uploads/resumable/part/'))
  assert.equal(partPosts.length, 2, 'an ambiguous PUT is re-signed and resent only after status reconciliation')
  assert.equal(JSON.parse(partPosts[0][1].body).sha256, JSON.parse(partPosts[1][1].body).sha256)
  assert.equal(acks, 1)
  assert.equal(JSON.parse(ackBodies[0]).sha256, JSON.parse(partPosts[1][1].body).sha256)
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(initRequestRecords(), [])
})

test('provider part rejection fails with resumable status without rewriting the part', async () => {
  const upload = setup()
  const file = testFile(['abcd'], 'part-rejection.txt')
  let mismatched = true
  let statusReads = 0
  let acks = 0
  let puts = 0
  const fetch = mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init('part-mismatch', 's3', 4)
    if (path.includes('/status/')) { statusReads++; return uploading('0', 4) }
    if (path.includes('/ack/')) {
      acks++
      return mismatched
        ? Response.json({ code: 'UPLOAD_PART_MISMATCH', message: 'The uploaded part did not match its expected size and checksum.' }, { status: 409 })
        : complete()
    }
    assert.fail(`unexpected ${path}`)
  }, () => { puts++; return new Response(null, { status: 200 }) })
  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(upload.progress.files[0].status, 'error')
  assert.equal(upload.progress.files[0].errorCode, 'DIRECT_UPLOAD_PROVIDER')
  assert.equal(upload.progress.files[0].canRetry, true)
  assert.equal(upload.commits, 0)
  assert.equal(puts, 1)
  assert.equal(acks, 1)
  assert.equal(statusReads, 1)
  assert.equal(checkpointRecords().length, 1)
  assert.equal(initRequestRecords().length, 1)
  mismatched = false
  await upload.retryFailedUpload(0)
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.equal(puts, 2)
  assert.equal(acks, 2)
  assert.equal(statusReads, 2)
  const partPosts = fetch.mock.calls.filter(([url]) => String(url).includes('/uploads/resumable/part/'))
  assert.equal(partPosts.length, 2)
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(initRequestRecords(), [])
})

test('acknowledgement retries share one bounded budget and completion publishes once', async () => {
  const upload = setup()
  const file = testFile(['abcd'], 'ack-bounded.txt')
  const ackBodies = []
  let acks = 0
  let statusReads = 0
  let puts = 0
  let failed = true
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init('ack-bounded', 's3', 4)
    if (path.includes('/status/')) {
      statusReads++
      return failed ? uploading('0', 4) : complete()
    }
    if (path.includes('/ack/')) {
      acks++
      ackBodies.push(options.body)
      throw new TypeError('Lost acknowledgement')
    }
    assert.fail(`unexpected ${path}`)
  }, () => { puts++; return new Response(null, { status: 200 }) })
  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(upload.progress.files[0].status, 'error')
  assert.equal(upload.commits, 0)
  assert.equal(acks, 4)
  assert.equal(statusReads, 4)
  assert.equal(puts, 1)
  assert.equal(new Set(ackBodies).size, 1, 'every ACK replay reuses the exact prepared body')
  assert.equal(checkpointRecords().length, 1)
  assert.equal(initRequestRecords().length, 1)
  failed = false
  await upload.retryFailedUpload(0)
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.equal(acks, 4, 'a completed status wins without another ACK')
  assert.equal(statusReads, 5)
  assert.equal(puts, 1)
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(initRequestRecords(), [])
})

test('lost final acknowledgement with unchanged status replays ACK only and completes once', async () => {
  const upload = setup()
  const file = testFile(['abcd'], 'final-ack.txt')
  const events = []
  const bodies = []
  let puts = 0
  mockDirectFetch((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) { events.push('init'); return init('final-ack', 's3', 4) }
    if (path.includes('/status/')) { events.push('status'); return uploading('0', 4) }
    if (path.includes('/ack/')) {
      bodies.push(options.body)
      if (bodies.length === 1) {
        events.push('ack-lost')
        throw new TypeError('Lost final acknowledgement')
      }
      events.push('ack-complete')
      return complete()
    }
    assert.fail(`unexpected ${path}`)
  }, () => { puts++; events.push('put'); return new Response(null, { status: 200 }) })
  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.equal(puts, 1)
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0], bodies[1])
  assert.deepEqual(events, ['init', 'put', 'ack-lost', 'status', 'ack-complete'])
})

afterEach(() => mock.restore())
