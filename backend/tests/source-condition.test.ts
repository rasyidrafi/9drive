import { test, afterEach, mock } from 'bun:test'
import { spyOnFetch } from './fetch-spy.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { sourceCondition, sourcePin } from '../src/modules/s3/source-condition.js'
import { requireStorageEtag } from '../src/modules/s3/direct-requirements.js'
import { fetchInput } from '../src/modules/workers/fetch-input.js'

const body = Buffer.from('content')
const digest = createHash('sha256').update(body).digest('hex')
const modifiedMs = Date.UTC(2025, 4, 1)
const modified = new Date(modifiedMs).toUTCString()
const pin = sourcePin({ etag: '""', modifiedMs }, { digest })
const ticket = { ...sourceCondition(pin).ticket, url: 'https://s3.test/input?X-Amz-Signature=fixture&X-Amz-SignedHeaders=host%3Bif-unmodified-since%3Brange' }

afterEach(() => { mock.restore() })

test('a dated source needs both a usable time and a verified digest, and cannot relax output checks', () => {
  assert.throws(() => sourcePin({ etag: '""' }, { digest }))
  assert.throws(() => sourcePin({ etag: '""', modifiedMs }, {}))
  assert.throws(() => sourcePin({ etag: undefined, modifiedMs }, { digest }))
  assert.throws(() => sourcePin({ etag: 'W/"a"', modifiedMs }, { digest }))
  assert.throws(() => requireStorageEtag('""'))
  assert.notEqual(sourcePin({ etag: '""', modifiedMs: modifiedMs + 1000 }, { digest }), pin)
  assert.notEqual(sourcePin({ etag: '""', modifiedMs }, { digest: 'f'.repeat(64) }), pin)
  const initial = sourcePin({ etag: '""', modifiedMs }, { verifying: true })
  assert.deepEqual(sourceCondition(initial).ticket, { lastModified: modified })
  assert.deepEqual(sourceCondition(pin).ticket, { lastModified: modified, sha256: digest })
})

async function read(range?: string, source: object = ticket) {
  return await fetchInput({ range, timeoutMs: 1000, signal: new AbortController().signal }, {
    request: async () => Response.json(source, { headers: { 'X-9Drive-Input': 's3' } }),
    receive: async response => Buffer.from(await response.arrayBuffer()),
  })
}

test('a worker rejects changed time and same-size changes, including a range spanning the whole object', async () => {
  let bytes = body
  let date = modified
  const transport = spyOnFetch(async (_url, options) => {
    const headers = new Headers(options?.headers)
    assert.equal(headers.get('if-unmodified-since'), modified)
    assert.equal(headers.get('if-match'), null)
    assert.equal(headers.get('authorization'), null)
    return new Response(bytes, { headers: { etag: '""', 'content-length': String(bytes.length), 'last-modified': date,
      ...(headers.has('range') && { 'content-range': 'bytes 0-6/7' }) } })
  })
  assert.deepEqual(await read(), body)
  date = new Date(modifiedMs + 1000).toUTCString()
  await assert.rejects(read())
  date = modified
  bytes = Buffer.from('changed')
  await assert.rejects(read())
  await assert.rejects(read('bytes=0-6'))
  await assert.rejects(read(undefined, { ...ticket, url: 'https://s3.test/input?X-Amz-Signature=fixture' }))
  await assert.rejects(read(undefined, { ...ticket, etag: '"conflicting"' }))
  // WHY: 1 success + 3 attempts each for the changed-time, changed-bytes, and range cases.
  assert.equal(transport.mock.calls.length, 10)
})
