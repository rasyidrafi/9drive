import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const src = fileURLToPath(new URL('../src', import.meta.url))
let vite, createUploadPreflight, setAuthSession, setHash

beforeAll(async () => {
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': src } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'upload-preflight-test-hash',
      load(id) {
        if (id === `${src}/modules/files/content-hash.ts`) return `
          let hash
          export const setHash = next => { hash = next }
          export const createUploadHasher = signal => ({ hash: file => hash(file, signal), close() {} })
        `
      },
    }],
  })
  ;({ createUploadPreflight } = await vite.ssrLoadModule('/src/modules/files/upload-preflight-controller.ts'))
  ;({ setAuthSession } = await vite.ssrLoadModule('/src/lib/auth.ts'))
  ;({ setHash } = await vite.ssrLoadModule('/src/modules/files/content-hash.ts'))
})

afterAll(async () => { await vite?.close() })

const makeFile = name => new File([name], name)
const makeHash = file => ({ sha256: file.name })
const serverMatch = (kind, sha256) => ({
  kind, sha256, fileId: `${sha256}-id`, name: `${sha256}-stored`, folderId: 'saved-folder',
  folderName: 'Photos', uploadedAt: '2026-06-04T08:43:25Z', compressed: kind === 'original',
})

function stubGlobal(key, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { configurable: true, value })
  onTestFinished(() => {
    if (original) Object.defineProperty(globalThis, key, original)
    else delete globalThis[key]
  })
}

function authenticate(id, sessionId = id) {
  setAuthSession({ accessToken: 'fake-access-token', sessionId, user: { id, name: id, email: `${id}@example.test` } })
}

function setup({ hash = makeHash, lookup = () => [], transfer, findPendingMatch } = {}) {
  const storage = new Map()
  stubGlobal('localStorage', {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  })
  stubGlobal('window', new EventTarget())
  authenticate('first-owner')
  setHash(hash)

  const requests = []
  const submissions = []
  const reviews = []
  const ready = Promise.withResolvers()
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    assert.equal(new URL(url, 'https://drive.example.test').pathname.replace(/^\/api/, ''), '/uploads/duplicates')
    assert.equal(options.method, 'POST')
    const { files } = JSON.parse(options.body)
    requests.push(files)
    return Response.json({ matches: await lookup(files, options.signal) })
  })
  const preflight = createUploadPreflight({
    queue: async options => { submissions.push(options); await transfer?.(options) },
    findPendingMatch,
    publish: review => {
      reviews.push(review)
      if (review?.rows) ready.resolve(review)
    },
  })
  onTestFinished(() => preflight.cancel())
  return { preflight, requests, submissions, reviews, ready: ready.promise }
}

test('hashes files serially and looks up at most 100 unique hashes per request', async () => {
  const first = Promise.withResolvers()
  const started = Promise.withResolvers()
  const hashed = []
  const { preflight, requests, submissions, reviews } = setup({
    hash: async file => {
      hashed.push(file.name)
      if (file.name === 'file-0') {
        started.resolve()
        await first.promise
      }
      return makeHash(file)
    },
  })
  const files = Array.from({ length: 101 }, (_, index) => makeFile(`file-${index}`))
  const upload = preflight.uploadFiles({ files, folderId: 'destination', targetAccountId: 'provider' })
  await started.promise
  assert.equal(preflight.hasPending(), true)
  assert.deepEqual(hashed, ['file-0'])
  assert.equal(reviews[0].rows, undefined)
  assert.equal(requests.length, 0)

  first.resolve()
  await upload
  assert.deepEqual(requests.map(chunk => chunk.length), [1, 100])
  assert.deepEqual(requests[0][0], { sha256: 'file-0' })
  assert.equal(reviews.at(-2).checked, 101)
  assert.equal(reviews.at(-1), null)
  assert.equal(submissions.length, 1)
  assert.equal(submissions[0].folderId, 'destination')
  assert.equal(submissions[0].targetAccountId, 'provider')
  assert.deepEqual(submissions[0].identities, files.map(file => ({ ...makeHash(file), allowDuplicate: false })))
})

test('reviews server and same-batch matches before forwarding aligned files and identities', async () => {
  const { preflight, ready, requests, submissions } = setup({
    hash: file => ({ sha256: file.name.startsWith('batch') ? 'batch' : file.name }),
    lookup: () => [serverMatch('original', 'exact'), serverMatch('pending', 'pending')],
  })
  const files = ['exact', 'batch-first', 'pending', 'batch-copy', 'new'].map(makeFile)
  const upload = preflight.uploadFiles({ files, folderId: null })
  const review = await ready
  assert.equal(requests.flat().length, 4)
  assert.equal(submissions.length, 0)
  assert.deepEqual(review.rows.map(({ index, kind, name }) => [index, kind, name]), [
    [0, 'original', 'exact-stored'], [2, 'pending', 'pending-stored'], [3, 'batch', 'batch-first'],
  ])
  assert.equal(review.rows[0].compressed, true)
  assert.equal(review.rows[0].folderId, 'saved-folder')

  review.onConfirm([4, 3, 2, 1, 1, 99])
  await upload
  assert.deepEqual(submissions[0].files.map(file => file.name), ['batch-first', 'pending', 'batch-copy', 'new'])
  assert.deepEqual(submissions[0].identities, [
    { sha256: 'batch', allowDuplicate: true }, { sha256: 'pending', allowDuplicate: true },
    { sha256: 'batch', allowDuplicate: true }, { sha256: 'new', allowDuplicate: false },
  ])
})

test('skipping every duplicate never submits an empty batch', async () => {
  const { preflight, ready, reviews, submissions } = setup({ lookup: () => [serverMatch('current', 'exact')] })
  const upload = preflight.uploadFiles({ files: [makeFile('exact')], folderId: null })
  const review = await ready
  review.onConfirm([])
  await upload
  assert.equal(reviews.at(-1), null)
  assert.equal(preflight.hasPending(), false)
  assert.equal(submissions.length, 0)
})

test('canceling the checking dialog stops hashing and never queues a transfer', async () => {
  const started = Promise.withResolvers()
  const { preflight, reviews, requests, submissions } = setup({
    hash: (file, signal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      started.resolve(signal)
    }),
  })
  const upload = preflight.uploadFiles({ files: [makeFile('cancel-me')], folderId: null })
  const signal = await started.promise
  reviews.at(-1).onCancel()
  await upload
  assert.equal(signal.aborted, true)
  assert.equal(reviews.at(-1), null)
  assert.equal(requests.length, 0)
  assert.equal(submissions.length, 0)
})

test('switching sessions cancels the active lookup and queued reviews, discarding late matches', async () => {
  const lookupStarted = Promise.withResolvers()
  const response = Promise.withResolvers()
  const hashed = []
  const { preflight, submissions, reviews } = setup({
    hash: file => { hashed.push(file.name); return makeHash(file) },
    lookup: (files, signal) => { lookupStarted.resolve(signal); return response.promise },
  })
  const first = preflight.uploadFiles({ files: [makeFile('first')], folderId: null })
  const second = preflight.uploadFiles({ files: [makeFile('second')], folderId: null })
  const signal = await lookupStarted.promise
  authenticate('first-owner', 'new-session-for-same-owner')
  assert.equal(signal.aborted, true)
  assert.equal(reviews.at(-1), null)
  await Promise.all([first, second])
  response.resolve([serverMatch('current', 'first')])
  assert.deepEqual(hashed, ['first'])
  assert.equal(submissions.length, 0)
  assert.ok(reviews.every(review => !review?.rows))
})

test('a stale confirmation after a change of owner cannot queue files', async () => {
  const { preflight, ready, reviews, submissions } = setup({ lookup: () => [serverMatch('current', 'exact')] })
  const upload = preflight.uploadFiles({ files: [makeFile('exact')], folderId: null })
  const review = await ready
  authenticate('next-owner')
  review.onConfirm([0])
  await upload
  assert.equal(reviews.at(-1), null)
  assert.equal(submissions.length, 0)
})

test('lookup failure rejects instead of bypassing duplicate checks', async () => {
  const { preflight, reviews, submissions } = setup({ lookup: () => { throw new Error('Network unavailable') } })
  const upload = preflight.uploadFiles({ files: [makeFile('example')], folderId: null })
  await assert.rejects(upload, /Could not check for duplicate files/)
  assert.equal(reviews.at(-1), null)
  assert.equal(submissions.length, 0)
})

test('hashes ahead of a stalled lookup with bounded buffering and holds the whole selection for consent', async () => {
  const firstLookup = Promise.withResolvers()
  const bufferFull = Promise.withResolvers()
  let hashed = 0
  const { preflight, ready, requests, submissions } = setup({
    hash: file => {
      if (++hashed === 101) bufferFull.resolve()
      return file.name === 'copy' ? { sha256: 'file-0' } : makeHash(file)
    },
    lookup: files => files[0].sha256 === 'file-0' ? firstLookup.promise : [],
  })
  const files = [...Array.from({ length: 101 }, (_, index) => makeFile(`file-${index}`)), makeFile('copy')]
  const upload = preflight.uploadFiles({ files, folderId: null })
  await bufferFull.promise
  await Promise.resolve()
  assert.equal(hashed, 101)
  assert.equal(requests.length, 1)
  assert.equal(submissions.length, 0)
  firstLookup.resolve([])
  const review = await ready
  assert.deepEqual(requests.map(part => part.length), [1, 100])
  assert.deepEqual(review.rows, [{ index: 101, kind: 'batch', name: 'file-0' }])
  review.onCancel()
  await upload
  assert.equal(submissions.length, 0)
})

test('later preflights overlap transfers but require consent for a match queued by the preceding selection', async () => {
  const priorTransfer = Promise.withResolvers()
  const queued = new Map()
  const hashed = []
  const { preflight, ready, submissions } = setup({
    hash: file => { hashed.push(file.name); return { sha256: 'same' } },
    transfer: async ({ files, identities }) => {
      queued.set(identities[0].sha256, files[0].name)
      await priorTransfer.promise
    },
    findPendingMatch: digest => queued.get(digest),
  })
  const first = preflight.uploadFiles({ files: [makeFile('first')], folderId: null })
  const second = preflight.uploadFiles({ files: [makeFile('second')], folderId: null })
  const review = await ready
  assert.deepEqual(hashed, ['first', 'second'])
  assert.deepEqual(review.rows, [{ index: 0, kind: 'queued', name: 'first' }])
  assert.equal(submissions.length, 1)
  assert.equal(submissions[0].identities[0].allowDuplicate, false)
  review.onConfirm([0])
  priorTransfer.resolve()
  await Promise.all([first, second])
  assert.equal(submissions[1].identities[0].allowDuplicate, true)
})

test('same name, size and MIME but different bytes upload without review', async () => {
  const { preflight, submissions, reviews } = setup({
    hash: async file => ({ sha256: createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex') }),
  })
  const files = ['abc', 'abd'].map(bytes => new File([bytes], 'same.mp4', { type: 'video/mp4' }))
  await preflight.uploadFiles({ files, folderId: null })
  assert.equal(submissions[0].files.length, 2)
  assert.ok(reviews.every(review => !review?.rows))
  assert.deepEqual(submissions[0].identities.map(identity => identity.allowDuplicate), [false, false])
}, 3000)

afterEach(() => mock.restore())
