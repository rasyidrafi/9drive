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

beforeEach(() => {
  const storage = new Map()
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
const init = (sessionId, provider) => Response.json({ sessionId, provider, offset: 0 }, { status: 201 })
const uploading = offset => Response.json({ status: 'uploading', offset })
const complete = () => Response.json({ status: 'completed' })
const rejected = () => Response.json({ message: 'Failed' }, { status: 502 })
const pathOf = url => new URL(url, 'https://example.test').pathname.replace(/^\/api\//, '/')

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
  const file = new File([new Uint8Array(CHUNK + 1)], 'photo.HEIF')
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
