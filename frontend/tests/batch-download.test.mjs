import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { afterEach, jest, test } from 'bun:test'
import { build } from 'vite'

const entry = 'batch-test-entry'
const bundle = await build({ configFile: false, envFile: false, logLevel: 'warn',
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [{ name: entry, resolveId: id => id === entry ? `\0${entry}` : null,
    load: id => id === `\0${entry}` ? `export * from '@/modules/files/batch-download'` : null }],
  build: { write: false, lib: { entry, formats: ['es'] }, rollupOptions: { input: entry } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const { saveBatchZip } = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } })
const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch; jest.useRealTimers() })
const destination = chunks => ({ createWritable: async () => new WritableStream({ write(chunk) { chunks.push(chunk) } }) })
const run = (extra = {}) => saveBatchZip({ fileIds: ['one'], destination: destination([]), progress: () => {}, signal: new AbortController().signal, pollIntervalMs: 1, ...extra })

test('polls the authenticated job and streams an anonymous archive', async () => {
  const calls = [], chunks = [], progress = []
  globalThis.fetch = async (url, options) => {
    calls.push([url, options])
    if (calls.length === 1) return Response.json({ archiveId: 'job', status: 'queued' })
    if (calls.length === 2) return Response.json({ archiveId: 'job', status: 'running' })
    if (calls.length === 3) return Response.json({ archiveId: 'job', status: 'ready', url: 'https://storage.test/archive' })
    return new Response('zip bytes')
  }
  await run({ destination: destination(chunks), progress: value => progress.push(value) })
  assert.deepEqual(JSON.parse(calls[0][1].body), { fileIds: ['one'] })
  assert.deepEqual(JSON.parse(calls[1][1].body), { archiveId: 'job' })
  assert.equal(calls[3][1].credentials, 'omit')
  assert.equal(calls[3][1].redirect, 'error')
  assert.equal(calls[3][1].referrerPolicy, 'no-referrer')
  assert.equal(Buffer.concat(chunks.map(x => Buffer.from(x))).toString(), 'zip bytes')
  assert.ok(progress.some(x => x.includes('Preparing')))
})

test('retries polling errors without recreating the job', async () => {
  let calls = 0
  globalThis.fetch = async () => ++calls === 1 ? Response.json({ archiveId: 'job', status: 'queued' }) : calls < 4 ? new Response('', { status: 503 }) : Response.json({ archiveId: 'job', status: 'failed' })
  await assert.rejects(run(), /preparation failed/)
  assert.equal(calls, 4)
})

test('retries a lost enqueue response by selection and polls only the returned job', async () => {
  const requests = []
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body))
    if (requests.length === 1) throw new TypeError('Network disconnected after enqueue')
    return requests.length === 2 ? Response.json({ archiveId: 'job', status: 'queued' }) : Response.json({ archiveId: 'different', status: 'running' })
  }
  await assert.rejects(run(), /Invalid archive job response/)
  assert.deepEqual(requests, [{ fileIds: ['one'] }, { fileIds: ['one'] }, { archiveId: 'job' }])
})

test('does not retry when archive admission rejects a full account', async () => {
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return Response.json({ code: 'ARCHIVE_QUEUE_FULL', message: 'Account backlog full.' }, { status: 429 })
  }
  await assert.rejects(run(), { message: 'Account backlog full.' })
  assert.equal(calls, 1)
})

test('backs off unchanged archive status up to the polling ceiling', async () => {
  jest.useFakeTimers()
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return Response.json({ archiveId: 'job', status: calls >= 6 ? 'failed' : 'queued' })
  }
  const check = assert.rejects(run({ pollIntervalMs: 4_000 }), /preparation failed/)
  await jest.advanceTimersByTimeAsync(12_000)
  assert.equal(calls, 3)
  await jest.advanceTimersByTimeAsync(14_999)
  assert.equal(calls, 3)
  await jest.advanceTimersByTimeAsync(30_001)
  await check
  assert.equal(calls, 6)
})

test('rejects invalid jobs and unsafe URLs', async () => {
  for (const job of [{ archiveId: 'job', status: 'ready', url: 'http://storage.test/' }, { archiveId: '', status: 'queued' }]) {
    globalThis.fetch = async () => Response.json(job)
    await assert.rejects(run(), /Invalid archive/)
  }
})

test('fences a pending archive before reporting user cancellation', async () => {
  const requests = []
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body)
    requests.push(body)
    if (body.cancel === true) return new Response(null, { status: 204 })
    if (body.fileIds) return Response.json({ archiveId: 'job', status: 'queued' })
    return new Promise(() => {})
  }
  const controller = new AbortController()
  const pending = run({ signal: controller.signal, pollIntervalMs: 1 })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(requests, [{ fileIds: ['one'] }, { archiveId: 'job' }, { archiveId: 'job', cancel: true }])
})

test('does not claim cancellation when the fence is not acknowledged', async () => {
  const requests = []
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body)
    requests.push(body)
    if (body.cancel === true) return Response.json({ code: 'ARCHIVE_UNAVAILABLE', message: 'Not cancelled.' }, { status: 409 })
    if (body.fileIds) return Response.json({ archiveId: 'job', status: 'queued' })
    return new Promise(() => {})
  }
  const controller = new AbortController()
  const pending = run({ signal: controller.signal, pollIntervalMs: 1 })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(pending, error => error.name !== 'AbortError' && /may still finish/.test(error.message))
  assert.ok(requests.some(request => request.cancel === true))
})

test('does not claim cancellation before an archive id is known', async () => {
  const requests = []
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body))
    return new Promise(() => {})
  }
  const controller = new AbortController()
  const pending = run({ signal: controller.signal })
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(pending, error => error.name !== 'AbortError' && /may still finish/.test(error.message))
  assert.deepEqual(requests, [{ fileIds: ['one'] }])
})

test('keeps a pending archive resumable after the browser preparation deadline', async () => {
  const requests = []
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body))
    return Response.json({ archiveId: 'job', status: 'queued' })
  }
  await assert.rejects(run({ timeoutMs: 5, pollIntervalMs: 1000 }), /may still be pending on the server.*same selection/)
  assert.deepEqual(requests, [{ fileIds: ['one'] }])
})

test('times out an in-flight request but does not apply the preparation deadline to the ZIP stream', async () => {
  globalThis.fetch = () => new Promise(() => {})
  await assert.rejects(run({ timeoutMs: 10 }), /may still be pending on the server/)
  const chunks = []
  globalThis.fetch = async (url) => {
    if (!url.startsWith('https://storage.test/')) return Response.json({ archiveId: 'job', status: 'ready', url: 'https://storage.test/archive' })
    await new Promise(resolve => setTimeout(resolve, 30))
    return new Response('zip bytes')
  }
  await run({ timeoutMs: 10, destination: destination(chunks) })
  assert.equal(chunks.length, 1)
})
