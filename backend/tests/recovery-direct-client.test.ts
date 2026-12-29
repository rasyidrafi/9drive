import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanupDirectScratch, recoveryInputLimit, runDirectAttempt } from '../src/modules/recovery/direct-client.js'

test('recovery reserves exactly the source, largest possible repair and safety margin', () => {
  const gib = 1024n ** 3n
  const capacity = 21n * gib + 12n
  expect(recoveryInputLimit(capacity)).toBe(10n * gib)
  expect(recoveryInputLimit(capacity - 1n)).toBe(10n * gib - 1n)
  expect(recoveryInputLimit(100n * gib)).toBe(10n * gib)
  expect(recoveryInputLimit(gib)).toBe(0n)
})

test('cleans only stale private direct scratch directories', async () => {
  const root = await mkdtemp(join(process.env.DIRECT_E2E_SCRATCH_PARENT ?? tmpdir(), 'direct-client-'))
  try {
    for (const name of ['.direct-abc123', '.direct-def456', 'other']) await mkdir(join(root, name), { mode: 0o700 })
    const old = new Date(Date.now() - 2 * 86_400_000)
    await utimes(join(root, '.direct-abc123'), old, old)
    await cleanupDirectScratch(root)
    expect((await readdir(root)).sort()).toEqual(['.direct-def456', 'other'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('downloads the pinned source and sends only terminal JSON to the coordinator', async () => {
  const root = await mkdtemp(join(process.env.DIRECT_E2E_SCRATCH_PARENT ?? tmpdir(), 'direct-client-'))
  const bytes = Buffer.from('%PDF-1.7 fixture')
  const originalFetch = globalThis.fetch
  let completed = false
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/claim') return Response.json({ lease: 'lease', inputBytes: bytes.length,
      inputDigest: createHash('sha256').update(bytes).digest('hex'), mimeType: 'application/pdf', input: { url: 'https://storage.invalid/object', etag: '"etag"' } })
    if (path === '/complete') {
      expect(request.headers.get('content-type')).toBe('application/json')
      expect(await request.json()).toEqual({ result: { kind: 'NOT_MEDIA', reason: 'NOT_VISUAL_MEDIA' }, format: 'pdf', detectedKind: 'not_media' })
      completed = true
      return new Response(null, { status: 204 })
    }
    return new Response(null, { status: 500 })
  } })
  globalThis.fetch = (async (input, init) => {
    if (String(input) === 'https://storage.invalid/object') {
      const headers = new Headers(init?.headers)
      expect(headers.get('if-match')).toBe('"etag"')
      expect(headers.has('authorization')).toBe(false)
      expect(init?.credentials).toBe('omit')
      expect(init && 'decompress' in init && init.decompress).toBe(false)
      return new Response(bytes, { headers: { etag: '"etag"' } })
    }
    return await originalFetch(input, init)
  }) as typeof fetch
  try {
    expect(await runDirectAttempt({ url: server.url.href, token: 'test-token', root,
      policy: { profiles: new Set(['png', 'bmff', 'jpeg', 'webp', 'gif']), partialGif: true }, signal: new AbortController().signal })).toBe(true)
    expect(completed).toBe(true)
    expect(await readdir(root)).toEqual([])
  } finally { globalThis.fetch = originalFetch; server.stop(true); await rm(root, { recursive: true, force: true }) }
})

test('rejects an insecure transfer URL and reports failure without leaking credentials', async () => {
  const root = await mkdtemp(join(process.env.DIRECT_E2E_SCRATCH_PARENT ?? tmpdir(), 'direct-client-'))
  const calls: string[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    calls.push(path)
    expect(request.headers.get('authorization')).toBe('Bearer test-token')
    if (path === '/claim') {
      expect(await request.json()).toMatchObject({ recoveryVersion: 2, profiles: ['png', 'bmff', 'jpeg', 'webp', 'gif'] })
      return Response.json({ lease: 'lease', inputBytes: 1, inputDigest: 'a'.repeat(64), mimeType: 'image/png',
        input: { url: 'http://example.invalid/object', etag: '"etag"' } })
    }
    expect(request.headers.get('x-recovery-lease')).toBe('lease')
    return new Response(null, { status: 204 })
  } })
  try {
    await expect(runDirectAttempt({ url: server.url.href, token: 'test-token', root,
      policy: { profiles: new Set(['png', 'bmff', 'jpeg', 'webp', 'gif']), partialGif: true }, signal: new AbortController().signal })).rejects.toThrow()
    expect(calls).toEqual(['/claim', '/fail'])
    expect(await readdir(root)).toEqual([])
  } finally { server.stop(true); await rm(root, { recursive: true, force: true }) }
})

test('capacity errors release the lease without spending an attempt and a changed ETag fails closed', async () => {
  const root = await mkdtemp(join(process.env.DIRECT_E2E_SCRATCH_PARENT ?? tmpdir(), 'direct-client-'))
  const originalFetch = globalThis.fetch
  const calls: string[] = []
  let code: string | undefined
  globalThis.fetch = (async (input, init) => {
    const path = new URL(String(input)).pathname
    calls.push(path)
    if (path === '/claim') return Response.json({ lease: 'lease', inputBytes: 1, inputDigest: 'a'.repeat(64),
      mimeType: 'image/png', input: { url: 'https://storage.invalid/object', etag: '"etag"' } })
    if (path === '/object') {
      if (code) throw Object.assign(new Error('pressure'), { code })
      return new Response('a', { headers: { etag: '"different"' } })
    }
    expect(new Headers(init?.headers).get('x-recovery-lease')).toBe('lease')
    return new Response(null, { status: 204 })
  }) as typeof fetch
  try {
    for (code of ['ENOSPC', 'EDQUOT', 'ENOMEM', 'EAGAIN', 'INSUFFICIENT_DISK_SPACE', 'WORKER_CAPACITY', undefined]) {
      calls.length = 0
      await expect(runDirectAttempt({ url: 'https://coordinator.invalid', token: 'test-token', root,
        policy: { profiles: new Set(['png', 'bmff', 'jpeg', 'webp', 'gif']), partialGif: true },
        signal: new AbortController().signal })).rejects.toThrow(code ? 'pressure' : 'Recovery input download failed')
      expect(calls).toEqual(['/claim', '/object', code ? '/capacity' : '/fail'])
      expect(await readdir(root)).toEqual([])
    }
  } finally { globalThis.fetch = originalFetch; await rm(root, { recursive: true, force: true }) }
})
