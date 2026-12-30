import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { runVerification } from '../src/modules/verification/direct-verification.js'

const options = () => ({ url: 'https://coordinator.invalid/base', token: 'secret', signal: new AbortController().signal })
const claim = (inputBytes: number, url = 'https://storage.invalid/object?signature=secret') => Response.json({
  lease: 'lease', inputBytes, input: { url, etag: '"etag"' },
})

test('streams pinned input and completes with its digest without forwarding bearer', async () => {
  const original = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (url, init) => {
    calls.push(String(url))
    const headers = new Headers(init?.headers)
    expect(init?.redirect).toBe('error')
    if (calls.length === 1) {
      expect(headers.get('authorization')).toBe('Bearer secret')
      return claim(3)
    }
    if (calls.length === 2) {
      expect(headers.get('authorization')).toBeNull()
      expect(headers.get('if-match')).toBe('"etag"')
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('a'))
        controller.enqueue(new TextEncoder().encode('bc'))
        controller.close()
      } }), { headers: { etag: '"etag"' } })
    }
    expect(headers.get('authorization')).toBe('Bearer secret')
    expect(headers.get('x-transfer-lease')).toBe('lease')
    expect(JSON.parse(String(init?.body))).toEqual({ digest: createHash('sha256').update('abc').digest('hex') })
    return new Response(null, { status: 204 })
  }) as typeof fetch
  try {
    expect(await runVerification(options())).toBe(true)
    expect(calls).toEqual(['https://coordinator.invalid/base/verification/claim', 'https://storage.invalid/object?signature=secret', 'https://coordinator.invalid/base/verification/complete'])
  } finally { globalThis.fetch = original }
})

test('returns false for no work', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch
  try { expect(await runVerification(options())).toBe(false) } finally { globalThis.fetch = original }
})

test('rejects incorrect lengths, insecure input, failed completion and secret-bearing failures', async () => {
  const original = globalThis.fetch
  try {
    for (const scenario of ['short', 'long', 'insecure', 'changed', 'complete', 'network']) {
      let calls = 0
      let released = false
      globalThis.fetch = (async (input: URL, init: RequestInit) => {
        if (String(input).endsWith('/verification/release')) {
          expect(String(input)).toBe('https://coordinator.invalid/base/verification/release')
          expect(new Headers(init.headers).get('x-transfer-lease')).toBe('lease')
          released = true
          return new Response(null, { status: 204 })
        }
        calls++
        if (scenario === 'network') throw new Error('secret https://storage.invalid/?secret')
        if (calls === 1) return claim(scenario === 'short' ? 4 : scenario === 'long' ? 2 : 3, scenario === 'insecure' ? 'http://storage.invalid/object' : undefined)
        if (calls === 2) return new Response('abc', { headers: { etag: scenario === 'changed' ? '"new"' : '"etag"' } })
        return new Response(null, { status: 500 })
      }) as unknown as typeof fetch
      await expect(runVerification(options())).rejects.toThrow('Upload verification failed')
      expect(released).toBe(scenario !== 'network')
      expect(calls).toBe(scenario === 'network' || scenario === 'insecure' ? 1 : scenario === 'complete' ? 3 : 2)
    }
  } finally { globalThis.fetch = original }
})

test('does not claim when already aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(runVerification({ ...options(), signal: controller.signal })).rejects.toThrow('Upload verification failed')
})
