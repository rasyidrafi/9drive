import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { prepareFormUpload } from '../src/modules/uploads/form-upload-stream.js'

const mib = 1024 * 1024
const large = 17 * mib + 31
const chunkSize = 64 * 1024
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const largeLimits = {
  expected: BigInt(large), max: BigInt(large), declaredMimeType: 'text/plain',
  expectedSha256: digest(Buffer.alloc(large, 0x61)),
}

function source(size: number, onChunk: () => void = () => {}) {
  return Readable.from((async function* () {
    for (let offset = 0; offset < size; offset += chunkSize) {
      onChunk()
      yield Buffer.alloc(Math.min(chunkSize, size - offset), 0x61)
    }
  })(), { objectMode: false, highWaterMark: chunkSize })
}

test('large form bodies stream with backpressure and retain all bytes', async () => {
  let produced = 0
  const upload = await prepareFormUpload({ ...largeLimits, stream: source(large, () => produced++) })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(produced < 10, `read ${produced} chunks without a consumer`)
  const hash = createHash('sha256')
  let actual = 0
  for await (const chunk of upload.body) { actual += chunk.length; hash.update(chunk) }
  assert.deepEqual(upload.assertValidated(), { sha256: largeLimits.expectedSha256, sizeBytes: BigInt(large) })
  assert.equal(actual, large)
  assert.equal(hash.digest('hex'), largeLimits.expectedSha256)
})

test('large uploads hold the last byte until the boundary and reject short or overlong input', async () => {
  for (const [actual, max, code] of [
    [large - 1, large, 'UPLOAD_SIZE_MISMATCH'],
    [large + 1, large + 10, 'UPLOAD_SIZE_MISMATCH'],
    [large + 1, large, 'UPLOAD_TOO_LARGE'],
  ] as const) {
    const upload = await prepareFormUpload({ ...largeLimits, stream: source(actual), max: BigInt(max) })
    let forwarded = 0
    await assert.rejects(async () => {
      for await (const chunk of upload.body) forwarded += chunk.length
    }, { code })
    // Destroying on validation failure may discard a final queued chunk, but
    // it must never deliver the complete declared body to the provider.
    assert.ok(forwarded <= Math.min(actual, large - 1))
    assert.equal((upload.validationError() as { code?: string })?.code, code)
  }
})

test('SHA-256 mismatch withholds the last byte for streamed input and rejects inline input', async () => {
  const expectedSha256 = '0'.repeat(64)
  const upload = await prepareFormUpload({ ...largeLimits, stream: source(large), expectedSha256 })
  let forwarded = 0
  await assert.rejects(async () => {
    for await (const chunk of upload.body) forwarded += chunk.length
  }, { code: 'UPLOAD_SHA256_MISMATCH' })
  assert.ok(forwarded > 0 && forwarded < large)
  assert.equal(upload.body.readableEnded, false)
  assert.throws(() => upload.assertValidated(), { code: 'UPLOAD_SHA256_MISMATCH' })
  await assert.rejects(prepareFormUpload({ ...largeLimits, stream: source(3), expected: 3n, expectedSha256 }), { code: 'UPLOAD_SHA256_MISMATCH' })
})

test('small uploads reject extra data without retaining it and sniff camera MIME', async () => {
  const extra = await assert.rejects(prepareFormUpload({ ...largeLimits, stream: source(large), expected: 3n }), { code: 'UPLOAD_SIZE_MISMATCH' })
  assert.equal(extra, undefined)
  const header = Buffer.from('00000018667479706176696600000000', 'hex')
  const upload = await prepareFormUpload({ stream: Readable.from([header]), expected: BigInt(header.length), max: BigInt(header.length), declaredMimeType: 'application/octet-stream', expectedSha256: digest(header) })
  assert.equal(upload.mimeType, 'image/avif')
  const chunks: Buffer[] = []
  for await (const chunk of upload.body) chunks.push(chunk)
  assert.deepEqual(Buffer.concat(chunks), header)
})

test('large camera files are sniffed from a fragmented prefix without buffering the body', async () => {
  const header = Buffer.from('00000018667479706176696600000000', 'hex')
  const input = Readable.from((async function* () {
    yield header.subarray(0, 3)
    yield header.subarray(3, 10)
    yield header.subarray(10)
    for (let left = large - header.length; left > 0; left -= chunkSize) yield Buffer.alloc(Math.min(left, chunkSize))
  })(), { objectMode: false, highWaterMark: chunkSize })
  const expectedBody = Buffer.alloc(large)
  header.copy(expectedBody)
  const upload = await prepareFormUpload({ ...largeLimits, stream: input, declaredMimeType: 'application/octet-stream', expectedSha256: digest(expectedBody) })
  assert.equal(upload.mimeType, 'image/avif')
  let bytes = 0
  for await (const chunk of upload.body) bytes += chunk.length
  upload.assertValidated()
  assert.equal(bytes, large)
})

test('empty, destroyed and errored inputs terminate without hanging', async () => {
  await assert.rejects(prepareFormUpload({ ...largeLimits, stream: Readable.from([]) }), { code: 'UPLOAD_SIZE_MISMATCH' })
  const tiny = await prepareFormUpload({ ...largeLimits, stream: Readable.from([Buffer.from('abc')]) })
  await assert.rejects(async () => { for await (const _chunk of tiny.body) { /* drain */ } }, { code: 'UPLOAD_SIZE_MISMATCH' })
  const destroyed = new Readable({ read() {} })
  destroyed.destroy()
  await assert.rejects(prepareFormUpload({ ...largeLimits, stream: destroyed }), /closed prematurely/)
  const failed = Readable.from((async function* () {
    yield Buffer.alloc(chunkSize)
    await new Promise<void>(resolve => setImmediate(resolve))
    throw new Error('incomplete multipart body')
  })(), { objectMode: false, highWaterMark: chunkSize })
  const upload = await prepareFormUpload({ ...largeLimits, stream: failed })
  await assert.rejects(async () => { for await (const _chunk of upload.body) { /* drain */ } }, /incomplete multipart body/)
})

test.skipIf(process.env.NINE_DRIVE_TEST_10_GIB !== '1')('streams exactly 10 GiB through form validation to a digesting sink', async () => {
  const size = 10_737_418_240
  const block = Buffer.alloc(mib)
  const count = size / block.length
  // Independent OpenSSL reference for 10 GiB of zero bytes.
  const sha256 = '732377e7f4a2abdc13ddfa1eb4c9c497fd2a2b294674d056cf51581b47dd586d'
  const stream = Readable.from((function* () {
    for (let index = 0; index < count; index++) yield block
  })(), { objectMode: false, highWaterMark: block.length })
  const upload = await prepareFormUpload({ stream, expected: BigInt(size), max: BigInt(size),
    declaredMimeType: 'application/octet-stream', expectedSha256: sha256 })
  const saved = createHash('sha256')
  let bytes = 0n
  for await (const chunk of upload.body) {
    bytes += BigInt(chunk.length)
    saved.update(chunk)
  }
  assert.deepEqual(upload.assertValidated(), { sha256, sizeBytes: BigInt(size) })
  assert.equal(bytes, BigInt(size))
  assert.equal(saved.digest('hex'), sha256)
}, 150_000)
