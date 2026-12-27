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
const init = (sessionId, provider = 's3', partSize) => Response.json({ sessionId, provider, partSize }, { status: 201 })
const uploading = (offset, partSize) => Response.json({ status: 'uploading', offset, partSize })
const complete = () => Response.json({ status: 'completed' })
const canceled = () => Response.json({ status: 'canceled' })
const rejected = (status = 400) => Response.json({ message: 'Failed' }, { status })
const pathOf = url => new URL(url, 'https://example.test').pathname.replace(/^\/api\//, '/')
const checkpointRecords = () => [...storage].filter(([key]) => key.startsWith('9drive:upload-checkpoints:'))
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

test('Google refreshes a chunk and automatically reconciles a lost response before replay', async () => {
  const upload = setup()
  const file = testFile([new Uint8Array(CHUNK), 'tail'], 'Photo.AVIF')
  const calls = []
  const chunks = []
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const path = pathOf(url)
    calls.push([path, options.headers.get?.('Authorization')])
    if (path.endsWith('/init')) {
      assert.deepEqual(JSON.parse(options.body), {
        fileName: file.name, mimeType: 'image/avif', sizeBytes: String(file.size), folderId: 'folder', targetAccountId: 'drive',
        ...fileIdentities.get(file),
      })
      return init('drive-session', 'google_drive')
    }
    if (path === '/auth/refresh') return Response.json({ accessToken: 'renewed' })
    if (path.includes('/status/')) return uploading(String(CHUNK))
    chunks.push({ range: options.headers.get('Content-Range'), body: options.body })
    assert.equal(options.headers.get('Content-Type'), 'application/octet-stream')
    assert.equal(options.headers.has('Content-Length'), false)
    if (chunks.length === 1) return rejected(401)
    if (chunks.length === 2) return uploading(String(CHUNK))
    if (chunks.length === 3) throw new TypeError('Connection lost')
    return complete()
  })
  await upload.uploadFiles(uploadOptions([file], { folderId: 'folder', targetAccountId: 'drive' }))
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.ok(upload.snapshots.some(snapshot => snapshot.files[0].status === 'retrying'))
  assert.deepEqual(calls.map(call => call[0]), [
    '/uploads/resumable/init', '/uploads/resumable/chunk/drive-session', '/auth/refresh',
    '/uploads/resumable/chunk/drive-session', '/uploads/resumable/chunk/drive-session',
    '/uploads/resumable/status/drive-session', '/uploads/resumable/chunk/drive-session',
  ])
  assert.strictEqual(chunks[0].body, chunks[1].body)
  assert.deepEqual(chunks.map(chunk => chunk.range), [
    `bytes 0-${CHUNK - 1}/${file.size}`, `bytes 0-${CHUNK - 1}/${file.size}`,
    `bytes ${CHUNK}-${file.size - 1}/${file.size}`, `bytes ${CHUNK}-${file.size - 1}/${file.size}`,
  ])
  assert.equal(await chunks.at(-1).body.text(), 'tail')
})

test('Google continues from both a partial PUT acknowledgement and a later status offset', async () => {
  const upload = setup()
  const partial = 1024 * 1024
  const file = testFile([new Uint8Array(partial), new Uint8Array(partial).fill(2), new Uint8Array(partial).fill(3)], 'video.mp4')
  const calls = []
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init('partial-ack', 'google_drive')
    if (path.includes('/status/')) {
      calls.push('status')
      return uploading(String(2 * partial))
    }
    calls.push(options.headers.get('Content-Range'))
    if (calls.length === 1) return uploading(String(partial))
    if (calls.length === 2) throw new TypeError('Lost partial acknowledgement')
    assert.equal(options.body.size, partial)
    assert.equal(new Uint8Array(await options.body.arrayBuffer())[0], 3)
    return complete()
  })

  await upload.uploadFiles(uploadOptions([file]))
  assert.deepEqual(calls, [
    `bytes 0-${file.size - 1}/${file.size}`,
    `bytes ${partial}-${file.size - 1}/${file.size}`,
    'status',
    `bytes ${2 * partial}-${file.size - 1}/${file.size}`,
  ])
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
})

test('a temporary refresh outage is retried without discarding the upload session', async () => {
  const upload = setup()
  const file = testFile(['hello'], 'photo.HEIF')
  const calls = []
  let refreshes = 0
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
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
    '/uploads/resumable/init', '/uploads/resumable/chunk/single', '/auth/refresh',
    '/uploads/resumable/status/single', '/auth/refresh', '/uploads/resumable/status/single',
    '/uploads/resumable/chunk/single',
  ])
})

test('an ambiguous S3 PUT reconciled as completed is not sent twice', async () => {
  const upload = setup()
  const file = testFile(['hello'], 'photo.HEIF')
  const calls = []
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    const path = pathOf(url)
    calls.push(path)
    if (path.endsWith('/init')) {
      assert.equal(JSON.parse(options.body).mimeType, 'image/heif')
      return init('single')
    }
    if (path.includes('/status/')) return complete()
    assert.strictEqual(options.body, file)
    throw new TypeError('Lost acknowledgement')
  })
  await upload.uploadFiles(uploadOptions([file]))
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 1)
  assert.deepEqual(calls, ['/uploads/resumable/init', '/uploads/resumable/chunk/single', '/uploads/resumable/status/single'])
})

test('the queue rejects a batch without one identity per file', async () => {
  const upload = setup()
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('must not request') })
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
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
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
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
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
  assert.deepEqual(chunkPaths, ['/uploads/resumable/chunk/winner'])
})

test('closing finished uploads resets the history and progress for the next batch', async () => {
  const upload = setup()
  spyOn(globalThis, 'fetch').mockImplementation((url, options) =>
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
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init(JSON.parse(options.body).fileName)
    const id = path.split('/').at(-1)
    assert.ok(path.includes('/chunk/'))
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

test('cancel during init drains its response and deletes the newly created session', async () => {
  const upload = setup()
  const gate = deferred()
  const calls = []
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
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
  spyOn(globalThis, 'fetch').mockImplementation(() => { inits++; return rejected(503) })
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
  spyOn(globalThis, 'fetch').mockImplementation(() => {
    inits++
    return Response.json({ message: 'Wait' }, { status: 429, headers: { 'Retry-After': '60' } })
  })
  await upload.uploadFiles(uploadOptions([testFile(['x'], 'x')]))
  assert.equal(inits, 1)
  assert.equal(upload.progress.status, 'error')
})

test('active cancellation aborts the request and retries a busy DELETE', async () => {
  const upload = setup()
  const started = deferred()
  const calls = []
  let deletes = 0
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    const path = pathOf(url)
    calls.push([options.method, path])
    if (path.endsWith('/init')) return init('cancel', 'google_drive')
    if (options.method === 'DELETE') return ++deletes === 1 ? rejected(409) : canceled()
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
    const fetch = spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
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
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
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
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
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
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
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
  spyOn(globalThis, 'fetch').mockImplementation(url => {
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
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    if (pathOf(url).endsWith('/init')) return init(`s${++inits}`)
    if (options.method === 'DELETE') return canceled()
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
  })
  const work = upload.uploadFiles(uploadOptions(Array.from({ length: 7 }, (_, n) => testFile(['x'], String(n)))))
  await until(() => inits === 3 && upload.progress.files.slice(0, 3).every(file => file.status === 'uploading'))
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
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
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
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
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
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    const path = pathOf(url)
    paths.push(path)
    if (path.endsWith('/init')) return mode === 'first' ? init('saved', 's3', S3_PART) : rejected()
    if (path.includes('/status/')) return mode === 'resume' ? uploading(String(2 * S3_PART), S3_PART) : uploading('0', S3_PART)
    if (mode === 'resume') {
      assert.equal(options.headers.get('Content-Range'), `bytes ${2 * S3_PART}-${file.size - 1}/${file.size}`)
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
  assert.deepEqual(Object.keys(checkpoint).sort(), ['expiresAt', 'fingerprint', 'partSize', 'sessionId'])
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
  storage.set(key, JSON.stringify([{ ...checkpoint, partSize: file.size }]))
  await setup().uploadFiles(uploadOptions([file], destination))
  assert.deepEqual(paths, Array(6).fill('/uploads/resumable/init'))
  storage.set(key, raw)

  mode = 'resume'
  const resumed = setup()
  await resumed.uploadFiles(uploadOptions([largeFile('end', 6)], destination))
  assert.equal(resumed.progress.status, 'done')
  assert.ok(resumed.snapshots.some(snapshot => snapshot.percent === 99))
  assert.equal(resumed.commits, 1)
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(paths.slice(6), ['/uploads/resumable/status/saved', '/uploads/resumable/chunk/saved'])
})

test('multipart restore reuses a session only for the same upload identity and duplicate decision', async () => {
  const file = largeFile()
  const identity = { ...fileIdentities.get(file), allowDuplicate: true }
  const options = { files: [file], folderId: null, identities: [identity] }
  const paths = []
  const inits = []
  let resume = false
  spyOn(globalThis, 'fetch').mockImplementation((url, request) => {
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
  assert.deepEqual(paths, ['/uploads/resumable/status/identity-saved', '/uploads/resumable/chunk/identity-saved'])
})

test('invalid multipart status cannot cause another PUT', async () => {
  const file = largeFile()
  let statusReads = 0
  let puts = 0
  spyOn(globalThis, 'fetch').mockImplementation(url => {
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
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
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
})

test('Web Locks serialize a shared saved session and prevent cross-tab discard', async () => {
  const file = largeFile()
  let mode = 'seed'
  let statusReads = 0
  let puts = 0
  let deletes = 0
  let serverCompleted = false
  const firstPart = deferred()
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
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

test('multipart checkpoint creation never rereads the file and completes before the first PUT', async () => {
  const upload = setup()
  const file = largeFile()
  const slice = file.slice.bind(file)
  const slices = spyOn(file, 'slice').mockImplementation((...args) => {
    const blob = slice(...args)
    blob.arrayBuffer = () => { throw new Error('Unexpected file read') }
    return blob
  })
  const reads = spyOn(file, 'arrayBuffer').mockImplementation(() => { throw new Error('Unexpected file read') })
  let puts = 0
  spyOn(globalThis, 'fetch').mockImplementation(url => {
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

test('in-flight byte progress is weighted by size and exposes speed and finalization', async () => {
  const upload = setup()
  const requests = []
  let now = 1000
  spyOn(Date, 'now').mockImplementation(() => now)
  const old = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest')
  class FakeXhr {
    upload = {}
    headers = new Headers()
    open(method, url) { this.method = method; this.url = url }
    setRequestHeader(name, value) { this.headers.set(name, value) }
    getAllResponseHeaders() { return 'content-type: application/json\r\n' }
    send(body) { this.body = body; requests.push(this) }
    abort() { this.onabort?.() }
    progress(loaded) { this.upload.onprogress({ loaded }) }
    complete() { this.status = 200; this.statusText = 'OK'; this.response = JSON.stringify({ status: 'completed' }); this.onload() }
  }
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: FakeXhr })
  onTestFinished(() => old ? Object.defineProperty(globalThis, 'XMLHttpRequest', old) : delete globalThis.XMLHttpRequest)
  spyOn(globalThis, 'fetch').mockImplementation((_url, options) => init(JSON.parse(options.body).fileName))
  const work = upload.uploadFiles(uploadOptions([testFile([new Uint8Array(100)], 'small'), testFile([new Uint8Array(900)], 'large')]))
  await until(() => requests.length === 2)
  const small = requests.find(request => request.url.endsWith('/small'))
  const large = requests.find(request => request.url.endsWith('/large'))
  now = 1100
  small.progress(100)
  large.progress(100)
  assert.equal(upload.progress.percent, 20)
  assert.equal(upload.progress.files[0].status, 'finalizing')
  assert.equal(upload.progress.files[0].percent, 99)
  assert.equal(upload.progress.files[1].percent, 11)
  assert.equal(upload.progress.files[1].bytesPerSecond, 1000)
  small.complete()
  await until(() => upload.commits === 1)
  assert.equal(upload.hasPendingUploads(), true)
  large.complete()
  await work
  assert.equal(upload.progress.percent, 100)
  assert.equal(upload.progress.files[1].bytesPerSecond, undefined)
  assert.equal(upload.commits, 2)
})

test('owner changes abort active work, drop the old queue, and cannot issue requests with the new owner', async () => {
  const upload = setup()
  const gate = deferred()
  const calls = []
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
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
    ['/uploads/resumable/chunk/new', 'Bearer new-token'],
  ])
})

test('invalid and non-advancing chunk responses fail rather than hanging', async () => {
  for (const offset of ['0', '4', '-1', 'NaN', undefined]) {
    const upload = setup()
    const fetch = spyOn(globalThis, 'fetch').mockImplementation(url => pathOf(url).endsWith('/init') ? init('invalid', 'google_drive') : uploading(offset))
    await upload.uploadFiles(uploadOptions([testFile(['test'], 'file')]))
    assert.equal(upload.progress.status, 'error')
    assert.equal(upload.commits, 0)
    assert.equal(fetch.mock.calls.length, 2)
    fetch.mockRestore()
  }
})


test('expired sessions are removed and only explicit retry starts a fresh upload', async () => {
  const upload = setup()
  let inits = 0
  spyOn(globalThis, 'fetch').mockImplementation(url => {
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

afterEach(() => mock.restore())
