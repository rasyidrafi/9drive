import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spyOn } from 'bun:test'

export function ticketFor(options, id = 'ticket', extraHeaders = {}) {
  const { offset, bytes, sha256 } = JSON.parse(options.body)
  assert.ok(Number.isSafeInteger(offset) && Number.isSafeInteger(bytes))
  assert.match(sha256, /^[0-9a-f]{64}$/)
  const url = new URL('https://storage.test/object')
  url.searchParams.set('X-Amz-Signature', id)
  url.searchParams.set('X-Amz-SignedHeaders', 'content-length;host;x-amz-checksum-sha256')
  return Response.json({ url: url.href, headers: {
    'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64'), ...extraHeaders,
  } })
}

// The API handles metadata. Only the storage mock accepts a Blob.
export function mockDirectFetch(control, put) {
  let sequence = 0
  const pending = new Map()
  return spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const target = new URL(url, 'https://app.test')
    if (target.origin === 'https://storage.test') {
      const signature = target.searchParams.get('X-Amz-Signature')
      const descriptor = pending.get(signature)
      assert.ok(descriptor)
      pending.delete(signature)
      assert.equal(options.method, 'PUT')
      assert.equal(options.credentials, 'omit')
      assert.equal(options.redirect, 'error')
      assert.equal(options.referrerPolicy, 'no-referrer')
      assert.equal(options.headers.has('Authorization'), false)
      assert.equal(options.body.size, descriptor.bytes)
      const digest = createHash('sha256').update(new Uint8Array(await options.body.arrayBuffer())).digest('hex')
      assert.equal(digest, descriptor.sha256)
      if (put) return put(options, descriptor)
      return new Response(null, { status: 200 })
    }
    assert.ok(!(options.body instanceof Blob))
    if (target.pathname.includes('/uploads/resumable/part/')) {
      assert.equal(options.method, 'POST')
      assert.match(options.headers.get('Authorization'), /^Bearer /)
      const id = String(++sequence)
      pending.set(id, { ...JSON.parse(options.body), sessionId: target.pathname.split('/').at(-1) })
      return ticketFor(options, id)
    }
    return control(url, options)
  })
}
