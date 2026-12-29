import { test, afterEach, mock } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativeWorkerClient, ProcessingWorkerClient } from '../src/index.ts'
import { spyOnFetch } from './fetch-spy.ts'

const base = 'https://drive.test/api'
const signal = new AbortController().signal
const worker = { id: 'job', leaseToken: 'lease', sizeBytes: '3' }
const job = { ...worker, task: 'image.rendition' as const, inputBytes: '3', params: {} }
const etag = '"storage-generation"'
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const webp = readFileSync(new URL('../../../worker/examples/real_models/fixture/cat-preview-384.webp', import.meta.url))
const url = 'https://storage.test/object?X-Amz-Signature=fixture&X-Amz-SignedHeaders=content-length%3Bif-match%3Bif-none-match%3Brange'
const body = Buffer.from('abc')
afterEach(() => mock.restore())

function fixture() {
  const state = { bytes: body, mismatch: false, relay: false, reject: false, storage: 0, verified: 0 }
  spyOnFetch(async (target, init) => {
    const request = new URL(String(target))
    const headers = new Headers(init?.headers)
    assert.equal(init?.redirect, 'error')
    if (request.hostname === 'storage.test') {
      state.storage++
      assert.equal(init?.credentials, 'omit')
      for (const key of ['authorization', 'cookie', 'x-worker-lease']) assert.equal(headers.has(key), false)
      if (init?.method === 'PUT') {
        const bytes = Buffer.from(await new Response(init.body).arrayBuffer())
        assert.equal(headers.get('content-length'), String(bytes.length))
        assert.deepEqual(bytes, state.bytes)
        return new Response(null, { status: headers.has('if-none-match') || state.reject ? 412 : 200 })
      }
      const bytes = state.mismatch ? Buffer.alloc(state.bytes.length) : state.bytes
      return new Response(bytes, { headers: { etag, 'content-length': String(bytes.length), 'content-type': 'image/webp' } })
    }
    assert.equal(request.hostname, 'drive.test')
    assert.equal(headers.get('authorization'), 'Bearer api')
    assert.equal(headers.get('x-worker-lease'), 'lease')
    assert.ok(init?.method === 'POST' || init?.method === 'GET')
    const payload = init.body ? JSON.parse(String(init.body)) : {}
    if (request.pathname.includes('/ai/')) {
      return Response.json({ frames: [{ bytes: state.bytes.length, url, sha256: sha(state.bytes), mimeType: 'image/webp' }] })
    }
    if (request.pathname.endsWith('/input') || payload.action === 'input') {
      if (state.relay) return new Response(body)
      return Response.json({ url, etag }, { headers: { 'X-9Drive-Input': 's3' } })
    }
    if (request.pathname.endsWith('/direct')) {
      if (payload.action === 'verify') return Response.json({ url, etag, sizeBytes: '3', sha256: sha(body) })
      if (payload.action === 'part') return Response.json({ url })
      assert.equal(payload.action, 'ack')
      return Response.json({ offset: '3' })
    }
    assert.equal(payload.bytes, state.bytes.length)
    assert.equal(payload.digest, sha(state.bytes))
    if (payload.action === 'sign') return Response.json({ url, headers: { 'if-none-match': '*', 'content-length': String(payload.bytes) } })
    assert.equal(payload.action, 'ack')
    if (payload.verifiedEtag === undefined) return Response.json({ url, etag }, { status: 202 })
    assert.equal(payload.verifiedEtag, etag)
    state.verified++
    return new Response(null, { status: 204 })
  })
  return state
}

test('processing consumes a ticket, reconciles conditional writes and never accepts API bodies', async () => {
  const state = fixture()
  const dir = await mkdtemp(join(tmpdir(), 'sdk-direct-'))
  try {
    const client = new ProcessingWorkerClient(base, 'api')
    const destination = join(dir, 'in')
    await client.downloadInput({ job, destination, signal })
    assert.deepEqual(await readFile(destination), body)
    const filePath = join(dir, 'out')
    await writeFile(filePath, body)
    const upload = () => client.uploadOutput({ job, filePath, name: 'out.bin', signal })
    await upload()
    assert.equal(state.verified, 1)
    state.mismatch = true
    await assert.rejects(upload(), { code: 'OUTPUT_FAILED' })
    assert.equal(state.verified, 1)
    state.relay = true
    await assert.rejects(client.downloadInput({ job, destination: join(dir, 'bad'), signal }), { code: 'INPUT_UNAVAILABLE' })
    assert.equal(state.storage, 5)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('dated source tickets bind the storage timestamp and the original digest', async () => {
  const lastModified = new Date('2025-01-01T00:00:00Z').toUTCString()
  let stamp = lastModified
  let bytes = body
  spyOnFetch(async (target, options) => {
    if (new URL(String(target)).hostname === 'drive.test') {
      return Response.json({ lastModified, sha256: sha(body), url: url.replace('if-match', 'if-unmodified-since') })
    }
    const headers = new Headers(options?.headers)
    assert.equal(headers.get('if-unmodified-since'), lastModified)
    assert.equal(headers.get('if-match'), null)
    return new Response(bytes, { headers: { 'last-modified': stamp, 'content-length': '3', etag: '""' } })
  })
  const client = new NativeWorkerClient(base, 'compression', 'api')
  const read = async () => (await client.input({ ...worker, task: 'image.compress' }, signal)).text()
  assert.equal(await read(), 'abc')
  bytes = Buffer.from('def')
  await assert.rejects(read())
  bytes = body
  stamp = new Date('2025-01-02T00:00:00Z').toUTCString()
  await assert.rejects(read())
})

test('compression requires direct multipart success, exact offset and stored digest', async () => {
  const state = fixture()
  const client = new NativeWorkerClient(base, 'compression', 'api')
  const compression = { ...worker, task: 'image.compress' }
  assert.equal(await (await client.input(compression, signal)).text(), 'abc')
  const send = () => client.putOutput(compression, { chunk: body, start: 0, total: 3, signal })
  assert.deepEqual(await send(), { offset: '3' })
  const verify = () => client.verifyOutput(compression, { bytes: 3, digest: sha(body) }, signal)
  await verify()
  state.mismatch = true
  await assert.rejects(verify(), { code: 'REQUEST_FAILED' })
  state.reject = true
  await assert.rejects(send(), { code: 'REQUEST_FAILED' })
})

test('thumbnail readback and AI previews reject any change in the output', async () => {
  const state = fixture()
  state.bytes = webp
  const media = new NativeWorkerClient(base, 'media', 'api')
  const ai = new NativeWorkerClient(base, 'ai', 'api')
  const aiJob = { ...worker, schemaVersion: 4, task: 'image.ocr' }
  await media.mediaResult(worker, webp, signal)
  assert.deepEqual(await ai.frames(aiJob, signal), [webp])
  state.mismatch = true
  await assert.rejects(ai.frames(aiJob, signal), { code: 'REQUEST_FAILED' })
  await assert.rejects(media.mediaResult(worker, webp, signal), { code: 'REQUEST_FAILED' })
  assert.equal(state.verified, 1)
})
