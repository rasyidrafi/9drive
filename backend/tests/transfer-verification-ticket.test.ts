import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { sourceCondition, sourcePin } from '../src/modules/s3/source-condition.js'
import { sourceTicket, verifiedSourceTicket } from '../src/modules/workers/source-ticket.js'
import { canEmitFirstVerificationTicket, firstVerificationTicket } from '../src/modules/verification/first-verification-ticket.js'
import { idleAbortSignal, verificationReadIdleMs } from '../src/modules/verification/read-idle.js'
import { runVerification } from '../src/modules/verification/direct-verification.js'

const body = Buffer.from('content')
const digest = createHash('sha256').update(body).digest('hex')
const modifiedMs = Date.UTC(2025, 4, 1)
const modified = new Date(modifiedMs).toUTCString()
const signedUrl = 'https://storage.invalid/object?X-Amz-Signature=sig&X-Amz-SignedHeaders=host%3Bif-unmodified-since'
const options = () => ({ url: 'https://coordinator.invalid/base', token: 'secret', signal: new AbortController().signal })
const firstTicket = () => ({ url: signedUrl, ...sourceCondition(sourcePin({ etag: '""', modifiedMs }, { verifying: true })).ticket })

test('first-verification schema admits the dated establishment pin without weakening shared schemas', () => {
  const dated = firstTicket()
  expect(firstVerificationTicket.parse(dated).lastModified).toBe(modified)
  expect('sha256' in dated).toBe(false)
  expect(firstVerificationTicket.safeParse(dated).success).toBe(true)
  // WHY: Shared consumers must keep rejecting a dated ticket with no digest.
  expect(sourceTicket.safeParse(dated).success).toBe(false)
  expect(verifiedSourceTicket.safeParse(dated).success).toBe(false)
  expect(firstVerificationTicket.safeParse({ ...dated, etag: '"etag"' }).success).toBe(false)
  expect(firstVerificationTicket.safeParse({ ...dated, sha256: 'not-a-digest' }).success).toBe(false)
  expect(firstVerificationTicket.safeParse({ url: signedUrl, etag: '"etag"', sha256: digest }).success).toBe(true)
  expect(canEmitFirstVerificationTicket(dated, null)).toBe(true)
  expect(canEmitFirstVerificationTicket(dated, digest)).toBe(false)
  expect(canEmitFirstVerificationTicket({ ...dated, sha256: digest }, digest)).toBe(true)
})

test('worker consumes the dated first-verification pin and completes with the computed digest', async () => {
  const original = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    calls.push(url.pathname)
    const headers = new Headers(init.headers)
    if (calls.length === 1) {
      expect(url.pathname).toBe('/base/verification/claim')
      expect(headers.get('authorization')).toBe('Bearer secret')
      return Response.json({ lease: 'lease', inputBytes: body.length, input: firstTicket() })
    }
    if (calls.length === 2) {
      expect(url.pathname).toBe('/object')
      expect(headers.get('if-unmodified-since')).toBe(modified)
      expect(headers.get('if-match')).toBeNull()
      return new Response(body, { headers: { etag: '""', 'last-modified': modified } })
    }
    expect(url.pathname).toBe('/base/verification/complete')
    expect(headers.get('x-transfer-lease')).toBe('lease')
    expect(JSON.parse(String(init.body))).toEqual({ digest })
    return new Response(null, { status: 204 })
  }) as unknown as typeof fetch
  try {
    expect(await runVerification(options())).toBe(true)
    expect(calls).toEqual(['/base/verification/claim', '/object', '/base/verification/complete'])
  } finally { globalThis.fetch = original }
})

test('a malformed claim releases its usable lease instead of stranding it', async () => {
  const original = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    calls.push(url.pathname)
    if (calls.length === 1) {
      // Both validators together is malformed; the lease itself is still readable.
      return Response.json({ lease: 'lease', inputBytes: body.length,
        input: { ...firstTicket(), etag: '"etag"' } })
    }
    expect(url.pathname).toBe('/base/verification/release')
    expect(new Headers(init.headers).get('x-transfer-lease')).toBe('lease')
    return new Response(null, { status: 204 })
  }) as unknown as typeof fetch
  try {
    await expect(runVerification(options())).rejects.toThrow('Upload verification failed')
    expect(calls).toEqual(['/base/verification/claim', '/base/verification/release'])
  } finally { globalThis.fetch = original }
})

test('an idle read deadline cancels a stalled fetch and releases the lease without corruption evidence', async () => {
  const original = globalThis.fetch
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const idleCallbacks: Array<() => void> = []
  const handles: ReturnType<typeof setTimeout>[] = []
  const setSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === verificationReadIdleMs) {
      // Keep a real, cleared handle for read-idle's clearTimeout while holding
      // the callback so the test can fire the idle deadline deterministically.
      const handle = originalSetTimeout(() => undefined, 2_147_483_647)
      handle.unref()
      idleCallbacks.push(() => fn(...args))
      handles.push(handle)
      return handle
    }
    return originalSetTimeout(fn as never, ms, ...args)
  }) as typeof setTimeout)
  const calls: string[] = []
  let cancelled = false
  const streamStarted = Promise.withResolvers<void>()
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    calls.push(url.pathname)
    if (url.pathname === '/base/verification/claim') {
      return Response.json({ lease: 'lease', inputBytes: body.length, input: firstTicket() })
    }
    if (url.pathname === '/object') {
      expect(new Headers(init.headers).get('if-unmodified-since')).toBe(modified)
      const stream = new ReadableStream({
        start(controller) { streamStarted.resolve() },
        cancel() { cancelled = true },
      })
      return new Response(stream, { headers: { etag: '""', 'last-modified': modified } })
    }
    expect(url.pathname).toBe('/base/verification/release')
    expect(new Headers(init.headers).get('x-transfer-lease')).toBe('lease')
    return new Response(null, { status: 204 })
  }) as unknown as typeof fetch
  try {
    const run = runVerification(options())
    await streamStarted.promise
    await delay(0)
    expect(idleCallbacks.length).toBeGreaterThan(0)
    idleCallbacks.at(-1)?.()
    await expect(run).rejects.toThrow('Upload verification failed')
    expect(cancelled).toBe(true)
    expect(calls).toEqual(['/base/verification/claim', '/object', '/base/verification/release'])
  } finally {
    setSpy.mockRestore()
    for (const handle of handles) originalClearTimeout(handle)
    globalThis.fetch = original
  }
})

test('idle signal aborts after silence and resets on progress', async () => {
  const controller = new AbortController()
  const idle = idleAbortSignal(controller.signal, 25)
  try {
    await delay(15)
    idle.progress()
    await delay(15)
    expect(idle.signal.aborted).toBe(false)
    await delay(20)
    expect(idle.signal.aborted).toBe(true)
  } finally { idle.stop() }
  const stopped = idleAbortSignal(new AbortController().signal, 20)
  stopped.stop()
  await delay(35)
  expect(stopped.signal.aborted).toBe(false)
})
