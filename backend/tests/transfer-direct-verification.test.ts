import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import * as timers from 'node:timers/promises'
import { runVerification } from '../src/modules/verification/direct-verification.js'
import { verificationHeartbeatHeader, verificationHeartbeatMs } from '../src/modules/verification/lease-policy.js'

const options = () => ({ url: 'https://coordinator.invalid/base', token: 'secret', signal: new AbortController().signal })
const claim = (inputBytes: number, url = 'https://storage.invalid/object?signature=secret', heartbeat = false) => Response.json({
  lease: 'lease', inputBytes, input: { url, etag: '"etag"' },
}, heartbeat ? { headers: { [verificationHeartbeatHeader]: '1' } } : undefined)

test('streams pinned input and completes with its digest without forwarding bearer', async () => {
  const original = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (url, init) => {
    calls.push(String(url))
    const headers = new Headers(init?.headers)
    expect(init?.redirect).toBe('error')
    if (calls.length === 1) {
      expect(headers.get('authorization')).toBe('Bearer secret')
      expect(headers.get(verificationHeartbeatHeader)).toBe('1')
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

test('negotiated heartbeat stays on the coordinator and settles before completion', async () => {
  const original = globalThis.fetch
  const renewStarted = Promise.withResolvers<void>()
  const renewal = Promise.withResolvers<Response>()
  const bytes = Promise.withResolvers<Response>()
  const sleep = spyOn(timers, 'setTimeout').mockImplementation(async (ms, value) => {
    expect(ms).toBe(verificationHeartbeatMs)
    return value as never
  })
  const calls: string[] = []
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    calls.push(url.pathname)
    if (url.pathname.endsWith('/claim')) return claim(3, undefined, true)
    if (url.pathname === '/object') return await bytes.promise
    expect(url.hostname).toBe('coordinator.invalid')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer secret')
    expect(new Headers(init.headers).get('x-transfer-lease')).toBe('lease')
    if (url.pathname.endsWith('/renew')) {
      renewStarted.resolve()
      return await renewal.promise
    }
    expect(url.pathname).toBe('/base/verification/complete')
    return new Response(null, { status: 204 })
  }) as unknown as typeof fetch
  try {
    const run = runVerification(options())
    await renewStarted.promise
    bytes.resolve(new Response('abc', { headers: { etag: '"etag"' } }))
    await timers.setImmediate()
    expect(calls).toEqual(['/base/verification/claim', '/object', '/base/verification/renew'])
    renewal.resolve(new Response(null, { status: 204 }))
    expect(await run).toBe(true)
    expect(calls.at(-1)).toBe('/base/verification/complete')
  } finally {
    globalThis.fetch = original
    sleep.mockRestore()
  }
})

test('a rejected heartbeat aborts the current storage request and does not send evidence', async () => {
  const original = globalThis.fetch
  const sleep = spyOn(timers, 'setTimeout').mockImplementation(async () => undefined as never)
  const calls: string[] = []
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    calls.push(url.pathname)
    if (url.pathname.endsWith('/claim')) return claim(3, undefined, true)
    if (url.pathname === '/object') return await new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true })
    })
    if (url.pathname.endsWith('/renew')) return new Response(null, { status: 409 })
    expect(url.pathname).toBe('/base/verification/release')
    return new Response(null, { status: 409 })
  }) as unknown as typeof fetch
  try {
    await expect(runVerification(options())).rejects.toThrow('Upload verification failed')
    expect(calls).toEqual(['/base/verification/claim', '/object', '/base/verification/renew', '/base/verification/release'])
  } finally {
    globalThis.fetch = original
    sleep.mockRestore()
  }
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
