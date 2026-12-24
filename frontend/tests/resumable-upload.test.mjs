import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// Exercise the production API helper, including refresh, with no HTTP server or local env file.
const entry = 'resumable-upload-test-entry'
const bundle = await build({
  configFile: false,
  envFile: false,
  logLevel: 'warn',
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [{
    name: entry,
    resolveId: (id) => id === entry ? `\0${entry}` : null,
    load: (id) => id === `\0${entry}` ? `export * from '@/lib/resumable-upload'; export * from '@/lib/auth'` : null,
  }],
  build: { write: false, lib: { entry, formats: ['es'], fileName: entry }, rollupOptions: { input: entry } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const { createUploadActions, setAuthSession } =
  await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)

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
  setAuthSession('initial', 'refresh', { id: 'test-user' })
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

const CHUNK = 5 * 1024 * 1024
const S3_PART = 8 * 1024 * 1024
const init = (sessionId, provider, partSize) => Response.json({ sessionId, provider, partSize, offset: 0 }, { status: 201 })
const uploading = (offset, partSize) => Response.json({ status: 'uploading', offset, partSize })
const complete = () => Response.json({ status: 'completed' })
const rejected = () => Response.json({ message: 'Failed' }, { status: 502 })
const pathOf = url => new URL(url, 'https://example.test').pathname.replace(/^\/api\//, '/')
const checkpointRecords = () => [...storage].filter(([key]) => key.startsWith('9drive:upload-checkpoints:'))
const largeFile = (tail = 'end', lastModified = 5) => new File([
  new Uint8Array(S3_PART).fill(41), new Uint8Array(S3_PART).fill(57), tail,
], 'private-photo.avif', { lastModified })

test('Google replays an expired-token chunk and resumes from the server offset after an upload error', async (t) => {
  const upload = setup()
  const file = new File([new Uint8Array(CHUNK).fill(41), 'tail'], 'Photo.AVIF')
  const requests = []
  const chunks = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = pathOf(url)
    const auth = options.headers.get?.('Authorization')
    requests.push([path, auth])
    if (path === '/uploads/resumable/init') {
      assert.deepEqual(JSON.parse(options.body), {
        fileName: file.name, mimeType: 'image/avif', sizeBytes: String(file.size), folderId: 'folder', targetAccountId: 'drive',
      })
      return init('drive-session', 'google_drive')
    }
    if (path === '/auth/refresh') {
      assert.deepEqual(JSON.parse(options.body), { refreshToken: 'refresh' })
      return Response.json({ accessToken: 'renewed' })
    }
    if (path === '/uploads/resumable/status/drive-session') return uploading(String(CHUNK))
    assert.equal(path, '/uploads/resumable/chunk/drive-session')
    assert.equal(options.method, 'PUT')
    assert.equal(options.headers.get('Content-Type'), 'application/octet-stream')
    assert.equal(options.headers.has('Content-Length'), false)
    chunks.push({ range: options.headers.get('Content-Range'), body: options.body })
    if (chunks.length === 1) return Response.json({ message: 'Expired' }, { status: 401 })
    if (chunks.length === 2) return uploading(String(CHUNK))
    if (chunks.length === 3) return rejected()
    return complete()
  })

  await upload.uploadFiles([file], 'folder', 'drive')
  assert.equal(upload.progress.status, 'error')
  assert.equal(upload.progress.percent, 99)
  assert.equal(upload.commits, 0)
  await upload.retryFailedUpload(0)
  await upload.retryFailedUpload(0) // A completed file is no longer retryable.
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.progress.files[0].status, 'done')
  assert.equal(upload.progress.percent, 100)
  assert.equal(upload.commits, 1)
  assert.deepEqual(requests, [
    ['/uploads/resumable/init', 'Bearer initial'],
    ['/uploads/resumable/chunk/drive-session', 'Bearer initial'],
    ['/auth/refresh', undefined],
    ['/uploads/resumable/chunk/drive-session', 'Bearer renewed'],
    ['/uploads/resumable/chunk/drive-session', 'Bearer renewed'],
    ['/uploads/resumable/status/drive-session', 'Bearer renewed'],
    ['/uploads/resumable/chunk/drive-session', 'Bearer renewed'],
  ])
  assert.deepEqual(chunks.map(chunk => chunk.range), [
    `bytes 0-${CHUNK - 1}/${file.size}`,
    `bytes 0-${CHUNK - 1}/${file.size}`,
    `bytes ${CHUNK}-${file.size - 1}/${file.size}`,
    `bytes ${CHUNK}-${file.size - 1}/${file.size}`,
  ])
  assert.strictEqual(chunks[0].body, chunks[1].body)
  assert.equal(chunks[0].body.size, CHUNK)
  assert.equal(await chunks[3].body.text(), 'tail')
})

test('S3 sends the original file in one PUT and consults status before repeating it', async (t) => {
  const upload = setup()
  const file = new File([new Uint8Array(2 * S3_PART)], 'photo.HEIF')
  let puts = 0
  let statusReads = 0
  t.mock.method(globalThis, 'fetch', (url, options) => {
    switch (pathOf(url)) {
      case '/uploads/resumable/init':
        assert.equal(JSON.parse(options.body).mimeType, 'image/heif')
        return init('s3-session', 's3')
      case '/uploads/resumable/status/s3-session':
        return ++statusReads === 1 ? uploading('0') : complete()
      default:
        assert.equal(pathOf(url), '/uploads/resumable/chunk/s3-session')
        assert.equal(options.method, 'PUT')
        assert.equal(options.headers.get('Content-Range'), `bytes 0-${file.size - 1}/${file.size}`)
        assert.equal(options.headers.get('Content-Type'), 'application/octet-stream')
        assert.strictEqual(options.body, file)
        if (++puts === 2) throw new TypeError('Connection closed')
        return rejected()
    }
  })

  await upload.uploadFiles([file], null)
  await upload.retryFailedUpload(0)
  assert.equal(upload.progress.status, 'error')
  assert.equal(upload.commits, 0)
  await upload.retryFailedUpload(0)
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.progress.percent, 100)
  assert.equal(upload.commits, 1)
  assert.equal(puts, 2)
  assert.equal(statusReads, 2)
  assert.deepEqual(checkpointRecords(), [])
})

test('same-name files retry independently, recovering both failed init and failed transfer', async (t) => {
  const upload = setup()
  const a = new File(['a'], 'photo.HeIc')
  const b = new File(['b'], 'photo.HeIc', { type: 'image/custom' })
  const c = new File(['c'], 'photo.HeIc')
  const mimeTypes = []
  const sent = []
  let statusReads = 0
  const fetch = t.mock.method(globalThis, 'fetch', (url, options) => {
    const path = pathOf(url)
    if (path === '/uploads/resumable/init') {
      const { mimeType, folderId, targetAccountId } = JSON.parse(options.body)
      assert.equal(folderId, 'folder')
      assert.equal(targetAccountId, 'target')
      mimeTypes.push(mimeType)
      return mimeTypes.length === 1 ? rejected() : init(`session-${mimeTypes.length}`, 's3')
    }
    if (path === '/uploads/resumable/status/session-2') {
      return ++statusReads === 1 ? Response.json({ status: 'failed', offset: '0' }) : uploading('0')
    }
    const attempt = [path.split('/').at(-1), options.body]
    sent.push(attempt)
    return sent.length === 1 ? rejected() : complete()
  })

  await upload.uploadFiles([a, b, c], 'folder', 'target')
  assert.deepEqual(upload.progress.files.map(file => file.status), ['error', 'error', 'done'])
  assert.equal(upload.progress.status, 'partial')
  assert.equal(upload.commits, 1)
  const before = fetch.mock.callCount()
  await upload.retryFailedUpload(2)
  assert.equal(fetch.mock.callCount(), before)
  await upload.retryFailedUpload(1)
  assert.equal(upload.progress.status, 'partial')
  assert.equal(upload.commits, 1)
  await Promise.all([upload.retryFailedUpload(1), upload.retryFailedUpload(1)])
  assert.deepEqual(upload.progress.files.map(file => file.status), ['error', 'done', 'done'])
  assert.equal(upload.progress.status, 'partial')
  await upload.retryFailedUpload(0)
  assert.equal(upload.progress.status, 'done')
  assert.equal(upload.commits, 3)
  assert.deepEqual(mimeTypes, ['image/heic', 'image/custom', 'image/heic', 'image/heic'])
  assert.deepEqual(sent.map(([id]) => id), ['session-2', 'session-3', 'session-2', 'session-4'])
  for (const [index, file] of [b, c, b, a].entries()) assert.strictEqual(sent[index][1], file)
})

test('dismissed and replaced batches do not retain failed retries or overwrite current progress', async (t) => {
  const upload = setup()
  const old = new File(['a'], 'old')
  let finishOld
  const waiting = new Promise(resolve => { finishOld = resolve })
  const fetch = t.mock.method(globalThis, 'fetch', (_url, options) => {
    const { fileName, mimeType } = JSON.parse(options.body)
    assert.equal(mimeType, 'application/octet-stream')
    return fileName === 'old' ? waiting : rejected()
  })

  const oldBatch = upload.uploadFiles([old], null)
  await upload.uploadFiles([new File(['b'], 'new')], null)
  assert.equal(upload.progress.status, 'error')
  const newProgress = upload.progress
  finishOld(rejected())
  await oldBatch
  assert.strictEqual(upload.progress, newProgress)
  upload.dismissUploadProgress()
  assert.equal(upload.progress.open, false)
  const numSnapshots = upload.snapshots.length
  await upload.retryFailedUpload(0)
  assert.equal(upload.progress.fileName, 'new')
  assert.equal(upload.snapshots.length, numSnapshots)
  assert.equal(fetch.mock.callCount(), 2)
})

test('an invalid or non-advancing chunk response ends in error instead of hanging or reporting success', async (t) => {
  for (const offset of ['0', '4', '-1', 'NaN', undefined]) {
    const upload = setup()
    const fetch = t.mock.method(globalThis, 'fetch', url => pathOf(url).endsWith('/init') ? init('session', 'google_drive') : uploading(offset))
    await upload.uploadFiles([new File(['test'], 'file')], null)
    assert.equal(upload.progress.status, 'error')
    assert.equal(upload.commits, 0)
    assert.equal(fetch.mock.callCount(), 2)
    fetch.mock.restore()
  }
})

test('multipart uses fixed-length parts, auth replay and the server offset after browser restart', async (t) => {
  const first = setup()
  const file = largeFile()
  const calls = []
  const chunks = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = pathOf(url)
    calls.push(path)
    if (path.endsWith('/init')) return init('multipart-1', 's3', S3_PART)
    if (path === '/auth/refresh') return Response.json({ accessToken: 'renewed' })
    if (path.includes('/status/')) return uploading(String(2 * S3_PART), S3_PART)
    assert.equal(path, '/uploads/resumable/chunk/multipart-1')
    assert.equal(options.method, 'PUT')
    assert.equal(options.headers.get('Content-Type'), 'application/octet-stream')
    assert.equal(options.headers.has('Content-Length'), false)
    assert.ok(options.body instanceof Blob && options.body !== file)
    chunks.push({ body: options.body, range: options.headers.get('Content-Range') })
    if (chunks.length === 1) return Response.json({ message: 'Expired' }, { status: 401 })
    assert.equal(options.headers.get('Authorization'), 'Bearer renewed')
    if (chunks.length === 2) return uploading(String(S3_PART), S3_PART)
    if (chunks.length === 3) throw new TypeError('Lost acknowledgement after the second part')
    return Response.json({ status: 'completed', offset: String(file.size) })
  })

  await first.uploadFiles([file], 'private-folder', 'private-target')
  assert.equal(first.progress.status, 'error')
  assert.equal(first.progress.files[0].percent, 50)
  assert.equal(first.commits, 0)
  assert.equal(first.getSavedUploadCount(), 1)
  const [[key, raw]] = checkpointRecords()
  const [metadata] = JSON.parse(raw)
  assert.deepEqual(Object.keys(metadata).sort(), ['expiresAt', 'fingerprint', 'partSize', 'sessionId'])
  assert.equal(metadata.sessionId, 'multipart-1')
  assert.match(metadata.fingerprint, /^[a-f0-9]{64}$/)
  for (const privateValue of [file.name, 'private-folder', 'private-target', 'initial', 'refresh', 'renewed']) {
    assert.equal(`${key}${raw}`.includes(privateValue), false)
  }

  const restarted = setup()
  await restarted.uploadFiles([largeFile('end', 6)], 'private-folder', 'private-target')
  assert.equal(restarted.progress.status, 'done')
  assert.ok(restarted.snapshots.some(snapshot => snapshot.percent === 99))
  assert.equal(restarted.commits, 1)
  assert.equal(restarted.getSavedUploadCount(), 0)
  assert.deepEqual(checkpointRecords(), [])
  assert.equal(calls.filter(path => path.endsWith('/init')).length, 1)
  assert.equal(calls.filter(path => path.includes('/status/')).length, 1)
  assert.strictEqual(chunks[0].body, chunks[1].body)
  assert.deepEqual(chunks.map(({ range, body }) => [range, body.size]), [
    [`bytes 0-${S3_PART - 1}/${file.size}`, S3_PART],
    [`bytes 0-${S3_PART - 1}/${file.size}`, S3_PART],
    [`bytes ${S3_PART}-${S3_PART * 2 - 1}/${file.size}`, S3_PART],
    [`bytes ${S3_PART * 2}-${file.size - 1}/${file.size}`, 3],
  ])
  assert.equal(await chunks.at(-1).body.text(), 'end')
})

test('checkpoints require identical contents, folder, target and signed-in owner, and expire', async (t) => {
  const file = largeFile()
  const paths = []
  t.mock.method(globalThis, 'fetch', url => {
    const path = pathOf(url)
    paths.push(path)
    return paths.length === 1 ? init('old', 's3', S3_PART) : rejected()
  })
  const original = setup()
  await original.uploadFiles([file], 'folder', 's3-account')
  assert.equal(original.getSavedUploadCount(), 1)

  await setup().uploadFiles([largeFile('bad')], 'folder', 's3-account')
  await setup().uploadFiles([file], 'other-folder', 's3-account')
  await setup().uploadFiles([file], 'folder', 'other-account')
  setAuthSession('other-token', 'other-refresh', { id: 'other-user' })
  const other = setup()
  assert.equal(other.getSavedUploadCount(), 0)
  assert.equal(await other.discardSavedUploads(), true)
  await other.uploadFiles([file], 'folder', 's3-account')
  setAuthSession('initial', 'refresh', { id: 'test-user' })
  assert.equal(original.getSavedUploadCount(), 1)
  const expired = Date.now() + 25 * 60 * 60 * 1000
  t.mock.method(Date, 'now', () => expired)
  assert.equal(original.getSavedUploadCount(), 0)
  await setup().uploadFiles([file], 'folder', 's3-account')
  assert.deepEqual(paths, [
    '/uploads/resumable/init', '/uploads/resumable/chunk/old',
    ...Array(5).fill('/uploads/resumable/init'),
  ])
})

test('multipart rejects a status offset between parts without sending another chunk', async (t) => {
  const first = setup()
  const file = largeFile()
  let puts = 0
  let reads = 0
  t.mock.method(globalThis, 'fetch', url => {
    const path = pathOf(url)
    if (path.endsWith('/init')) return init('unaligned', 's3', S3_PART)
    if (path.includes('/status/')) {
      reads++
      return uploading(String(S3_PART + 1), S3_PART)
    }
    puts++
    return rejected()
  })
  await first.uploadFiles([file], null)
  const restarted = setup()
  await restarted.uploadFiles([file], null)
  assert.equal(restarted.progress.status, 'error')
  assert.equal(restarted.getSavedUploadCount(), 1)
  assert.equal(restarted.commits, 0)
  assert.equal(puts, 1)
  assert.equal(reads, 1)
})

test('a completed status after restart clears the saved session without another PUT', async (t) => {
  const file = largeFile()
  const paths = []
  t.mock.method(globalThis, 'fetch', url => {
    const path = pathOf(url)
    paths.push(path)
    if (path.endsWith('/init')) return init('committed', 's3', S3_PART)
    if (path.includes('/status/')) return Response.json({ status: 'completed', offset: String(file.size) })
    return rejected()
  })
  await setup().uploadFiles([file], null)
  const restarted = setup()
  await restarted.uploadFiles([file], null)
  assert.equal(restarted.progress.status, 'done')
  assert.equal(restarted.commits, 1)
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(paths, ['/uploads/resumable/init', '/uploads/resumable/chunk/committed', '/uploads/resumable/status/committed'])
})

test('cancel drains the in-flight part, aborts once, and removes the browser checkpoint', async (t) => {
  const upload = setup()
  const calls = []
  let partStarted, finishPart
  const starting = new Promise(resolve => { partStarted = resolve })
  const sending = new Promise(resolve => { finishPart = resolve })
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const path = pathOf(url)
    calls.push([options.method, path])
    if (path.endsWith('/init')) return init('cancel', 's3', S3_PART)
    if (options.method === 'DELETE') return new Response(null, { status: 204 })
    partStarted()
    return sending
  })
  const pending = upload.uploadFiles([largeFile()], null)
  await starting
  assert.equal(upload.progress.files[0].canCancel, true)
  assert.equal(checkpointRecords().length, 1)
  await Promise.all([upload.cancelUpload(0), upload.cancelUpload(0)])
  assert.equal(upload.progress.files[0].status, 'canceling')
  assert.equal(calls.length, 2)
  finishPart(uploading(String(S3_PART), S3_PART))
  await pending
  assert.equal(upload.progress.status, 'canceled')
  assert.equal(upload.commits, 0)
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(calls, [
    ['POST', '/uploads/resumable/init'],
    ['PUT', '/uploads/resumable/chunk/cancel'],
    ['DELETE', '/uploads/resumable/cancel'],
  ])
})

test('a saved upload can be discarded without selecting its file, retaining it if abort fails', async (t) => {
  const original = setup()
  const calls = []
  let deletes = 0
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const path = pathOf(url)
    calls.push([options.method, path])
    if (path.endsWith('/init')) return init('discard', 's3', S3_PART)
    if (options.method === 'DELETE' && ++deletes === 2) return new Response(null, { status: 204 })
    return rejected()
  })
  await original.uploadFiles([largeFile()], null)
  const restarted = setup()
  assert.equal(restarted.getSavedUploadCount(), 1)
  assert.equal(await restarted.discardSavedUploads(), false)
  assert.equal(restarted.getSavedUploadCount(), 1)
  assert.equal(await restarted.discardSavedUploads(), true)
  assert.equal(restarted.getSavedUploadCount(), 0)
  assert.deepEqual(checkpointRecords(), [])
  assert.deepEqual(calls, [
    ['POST', '/uploads/resumable/init'],
    ['PUT', '/uploads/resumable/chunk/discard'],
    ['DELETE', '/uploads/resumable/discard'],
    ['DELETE', '/uploads/resumable/discard'],
  ])
})


test('upload panel distinguishes queued items, exposes only supported photo previews and releases them on dismiss', async t => {
  const upload = setup()
  const photo = new File(['a'], 'preview.jpg', { type: 'image/jpeg' })
  const text = new File(['b'], 'notes.txt', { type: 'text/plain' })
  t.mock.method(globalThis, 'fetch', async () => rejected())
  const batch = upload.uploadFiles([photo, text], null)
  assert.equal(upload.progress.files[0].preview, photo)
  assert.equal(upload.progress.files[1].preview, undefined)
  assert.deepEqual(upload.progress.files.map(file => file.queued), [false, true])
  await batch
  assert.deepEqual(upload.progress.files.map(file => file.queued), [false, false])
  upload.dismissUploadProgress()
  assert.equal(upload.progress.files[0].preview, undefined)
})
