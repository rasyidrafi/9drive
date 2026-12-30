import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const stubs = {
  'api.ts': `export const requestThumbnail = (...args) => globalThis.__individualFace(...args);`,
  'thumbnail-binary-batch.ts': `export const createThumbnailBinaryBatch = () => ({ request: (...args) => globalThis.__localFace(...args) });`,
  'thumbnail-database.ts': `export const thumbnailBinding = () => globalThis.__faceBinding;`,
  'thumbnail-policy.ts': `export const canReuseSession = () => true;`,
  'thumbnail-queue.ts': `export const scheduleThumbnail = options => { globalThis.__faceSchedule = options; return { ready: options.request(options.path, new AbortController().signal), promote() {}, cancel() {} } };`,
}
const bundle = await build({
  configFile: false, envFile: false, logLevel: 'warn', mode: 'ai',
  resolve: { alias: { '@': fileURLToPath(new URL('../../src', import.meta.url)) } },
  plugins: [{ name: 'people-read-stubs', enforce: 'pre',
    resolveId(source, importer) {
      if (!importer?.endsWith('/people-thumbnail-read.ts')) return null
      const name = `${source.split('/').at(-1)}.ts`
      return name in stubs ? `\0stub:${name}` : null
    },
    load(id) { return id.startsWith('\0stub:') ? stubs[id.slice(6)] : null },
  }],
  build: { write: false, lib: { entry: fileURLToPath(new URL('../../src/lib/people-thumbnail-read.ts', import.meta.url)), formats: ['es'] },
    rollupOptions: { output: { codeSplitting: false } } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const { scheduleReadyFace, scheduleResolvedFace } = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)
function webp(width = 8) {
  const bytes = new Uint8Array(30)
  const view = new DataView(bytes.buffer)
  bytes.set(Buffer.from('RIFF'), 0)
  view.setUint32(4, bytes.length - 8, true)
  bytes.set(Buffer.from('WEBPVP8X'), 8)
  view.setUint32(16, 10, true)
  bytes[24] = width - 1
  bytes[25] = (width - 1) >> 8
  bytes[27] = 7
  return new Blob([bytes], { type: 'image/webp' })
}
async function digest(blob) { return Buffer.from(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())).toString('hex') }

test('ready People bytes are verified, misses resolve individually and invalid batches never fall back', async () => {
  globalThis.__faceBinding = 'session'
  const blob = webp()
  let individual = 0
  let args
  globalThis.__individualFace = async path => { individual++; assert.match(path, /frame=2&ignored=1$/); return { blob, retryAfter: null } }
  const grant = { id: 'a'.repeat(64), ignored: true, frame: 2, state: 'ready', revision: 'b'.repeat(64), bytes: blob.size, digest: await digest(blob), local: true }
  const run = item => scheduleReadyFace(item, { binding: 'session', options: { path: 'key', priority: 'visible' } }).ready
  try {
    globalThis.__localFace = async item => { args = item; return blob }
    assert.equal((await run(grant)).blob.size, blob.size)
    assert.equal(globalThis.__faceSchedule.grantState, undefined)
    assert.deepEqual(args.value, { id: grant.id, ignored: true, frame: 2, revision: grant.revision })
    assert.equal(individual, 0)
    globalThis.__localFace = async () => undefined
    assert.equal((await run(grant)).blob.size, blob.size)
    assert.equal(individual, 1)
    const { local: _local, ...receipt } = grant
    assert.equal((await run({ ...receipt, cached: true })).blob.size, blob.size)
    assert.equal(individual, 2)
    globalThis.__localFace = async () => blob
    await assert.rejects(run({ ...grant, digest: 'e'.repeat(64) }), /Invalid People thumbnail/)
    const oversized = webp(200)
    globalThis.__localFace = async () => oversized
    await assert.rejects(run({ ...grant, digest: await digest(oversized) }), /Invalid People thumbnail/)
    globalThis.__localFace = async () => { throw new Error('Malformed batch') }
    await assert.rejects(run(grant), /Malformed batch/)
    assert.equal(individual, 2)
    globalThis.__localFace = async () => { globalThis.__faceBinding = 'different'; return blob }
    await assert.rejects(run(grant), { name: 'AbortError' })
    globalThis.__faceBinding = 'session'
    assert.equal((await scheduleResolvedFace(grant, { binding: 'session', options: { path: 'key', priority: 'visible' } }).ready).blob.size, blob.size)
    assert.equal(individual, 3)
    assert.equal(globalThis.__faceSchedule.grantState, 'resolve')
    assert.equal(globalThis.__faceSchedule.priority, 'visible')
    globalThis.__individualFace = async () => ({ blob: oversized, retryAfter: null })
    await assert.rejects(scheduleResolvedFace(grant, { binding: 'session', options: { path: 'key', priority: 'visible' } }).ready, /Invalid People thumbnail/)
  } finally { delete globalThis.__faceBinding; delete globalThis.__individualFace; delete globalThis.__localFace; delete globalThis.__faceSchedule }
})


test('direct People reads are signed, verified and session-bound; only failed verification repairs individually', async () => {
  globalThis.__faceBinding = 'session'
  const blob = webp()
  const originalFetch = globalThis.fetch
  const url = 'https://storage.example/face?X-Amz-Signature=abc&X-Amz-SignedHeaders=host%3Bif-match'
  const grant = { id: 'a'.repeat(64), ignored: false, state: 'ready', revision: 'b'.repeat(64), bytes: blob.size, digest: await digest(blob), url, ifMatch: '"etag"' }
  const run = item => scheduleReadyFace(item, { binding: 'session', options: { path: 'key', priority: 'visible' } }).ready
  let individual = 0
  let direct = 0
  let response = blob
  globalThis.__individualFace = async () => { individual++; return { blob, retryAfter: null } }
  globalThis.__localFace = async () => { throw new Error('Unexpected local read') }
  globalThis.fetch = async (target, options) => {
    direct++
    assert.equal(target.href, url)
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    assert.equal(options.cache, 'no-store')
    assert.equal(options.headers.get('If-Match'), '"etag"')
    return new Response(response, { status: 200 })
  }
  try {
    assert.equal((await run(grant)).blob.size, blob.size)
    assert.equal(individual, 0)
    response = webp(9)
    assert.equal((await run(grant)).blob.size, blob.size)
    assert.equal(individual, 1)
    const tooWide = webp(200)
    response = tooWide
    await assert.rejects(run({ ...grant, digest: await digest(tooWide) }), /Invalid People thumbnail/)
    assert.equal(individual, 2)
    globalThis.fetch = async () => { globalThis.__faceBinding = 'other'; return new Response(blob) }
    await assert.rejects(run(grant), { name: 'AbortError' })
    assert.equal(individual, 2)
    assert.equal(direct, 3)
  } finally {
    globalThis.fetch = originalFetch
    delete globalThis.__faceBinding; delete globalThis.__individualFace; delete globalThis.__localFace; delete globalThis.__faceSchedule
  }
})
