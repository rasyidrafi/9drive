import { test, expect } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, statfs, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { cleanupRemoteScratch, runRemoteAttempt } from '../src/modules/recovery/remote-client.js'

test('removes only old private remote scratch directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'remote-recovery-'))
  try {
    for (const name of ['.remote-abc123', '.remote-def456', '.remote-ghi789', 'other']) await mkdir(join(root, name), { mode: name === '.remote-ghi789' ? 0o755 : 0o700 })
    const old = new Date(Date.now() - 2 * 86_400_000)
    for (const name of ['.remote-abc123', '.remote-ghi789', 'other']) await utimes(join(root, name), old, old)
    await cleanupRemoteScratch(root)
    expect((await readdir(root)).sort()).toEqual(['.remote-def456', '.remote-ghi789', 'other'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('claims only configured profiles and rejects a corrupt transfer, cleaning scratch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'remote-recovery-'))
  const bytes = Buffer.from('not the promised bytes')
  const calls: string[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    calls.push(path)
    expect(request.headers.get('authorization')).toBe('Bearer test-token')
    if (path === '/claim') {
      const body = await request.json() as { tasks: Array<{ profiles: string[]; maxInputBytes: number }> }
      expect(body.tasks).toHaveLength(1)
      expect(body.tasks[0]?.profiles).toEqual(['png'])
      const fs = await statfs(root, { bigint: true })
      expect(BigInt(body.tasks[0]?.maxInputBytes ?? 0)).toBeLessThanOrEqual((fs.bavail * fs.bsize - 1_073_741_824n - 12n) / 4n)
      return Response.json({ lease: 'lease', task: 'image.recovery', profile: 'png', recoveryVersion: 1,
        inputBytes: bytes.length, inputDigest: createHash('sha256').update('wrong').digest('hex'), maxOutputBytes: 1000 })
    }
    expect(request.headers.get('X-Recovery-Lease')).toBe('lease')
    return new Response(bytes)
  } })
  try {
    await expect(runRemoteAttempt({ url: server.url.href, token: 'test-token', root,
      policy: { profiles: new Set(['png']), partialGif: false }, signal: new AbortController().signal })).rejects.toThrow()
    expect(calls).toEqual(['/claim', '/input'])
    expect(await readdir(root)).toEqual([])
  } finally { server.stop(true); await rm(root, { recursive: true, force: true }) }
})

test('returns false on an empty claim', async () => {
  const root = await mkdtemp(join(tmpdir(), 'remote-recovery-'))
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 204 }) })
  try {
    expect(await runRemoteAttempt({ url: server.url.href, token: 'test-token', root,
      policy: { profiles: new Set(['png']), partialGif: false }, signal: new AbortController().signal })).toBe(false)
  } finally { server.stop(true); await rm(root, { recursive: true, force: true }) }
})

test('streams a verified PNG result and proof', async () => {
  const root = await mkdtemp(join(tmpdir(), 'remote-recovery-'))
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ff0000' } }).png().toBuffer()
  const digest = createHash('sha256').update(bytes).digest('hex')
  let completed = false
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/claim') return Response.json({ lease: 'lease', task: 'image.recovery', profile: 'png',
      recoveryVersion: 1, inputBytes: bytes.length, inputDigest: digest, maxOutputBytes: bytes.length + 12, mimeType: 'application/octet-stream' })
    if (path === '/input') return new Response(bytes)
    if (path === '/complete') {
      const metadata = JSON.parse(Buffer.from(request.headers.get('X-Recovery-Result') ?? '', 'base64url').toString())
      expect(metadata.result).toEqual({ kind: 'NORMAL', mime: 'image/png' })
      expect(metadata.proof).toEqual({ digest, bytes: bytes.length })
      expect(Buffer.from(await request.arrayBuffer()).equals(bytes)).toBe(true)
      completed = true
      return new Response(null, { status: 204 })
    }
    return new Response(null, { status: 404 })
  } })
  try {
    expect(await runRemoteAttempt({ url: server.url.href, token: 'test-token', root,
      policy: { profiles: new Set(['png']), partialGif: false }, signal: new AbortController().signal })).toBe(true)
    expect(completed).toBe(true)
    expect(await readdir(root)).toEqual([])
  } finally { server.stop(true); await rm(root, { recursive: true, force: true }) }
})

test('uses the original MIME for an unchanged verified image', async () => {
  const root = await mkdtemp(join(tmpdir(), 'remote-recovery-'))
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ff0000' } }).png().toBuffer()
  let completed = false
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/claim') return Response.json({ lease: 'lease', task: 'image.recovery', profile: 'png', recoveryVersion: 1,
      inputBytes: bytes.length, inputDigest: createHash('sha256').update(bytes).digest('hex'), maxOutputBytes: bytes.length + 12, mimeType: 'image/png' })
    if (path === '/input') return new Response(bytes)
    const metadata = JSON.parse(Buffer.from(request.headers.get('X-Recovery-Result') ?? '', 'base64url').toString())
    expect(metadata.result).toEqual({ kind: 'UNCHANGED' })
    expect((await request.arrayBuffer()).byteLength).toBe(0)
    completed = true
    return new Response(null, { status: 204 })
  } })
  try {
    expect(await runRemoteAttempt({ url: server.url.href, token: 'test-token', root,
      policy: { profiles: new Set(['png']), partialGif: false }, signal: new AbortController().signal })).toBe(true)
    expect(completed).toBe(true)
  } finally { server.stop(true); await rm(root, { recursive: true, force: true }) }
})
