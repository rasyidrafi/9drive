import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import { RecoveryBridge, RemoteCapacityError } from '../src/modules/recovery/remote-bridge.js'
import { verifyRemoteOutput } from '../src/modules/recovery/remote-verifier.js'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const capabilities = { tasks: [{ task: 'video.recovery', recoveryVersion: 1, profiles: ['bmff'], maxInputBytes: 20, maxOutputBytes: 20 }] }

describe('recovery bridge', () => {
  test('matches capability, streams input, and verifies output before resolving', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-'))
    try {
      const bridge = new RecoveryBridge()
      const controller = new AbortController()
      let proof: unknown
      const result = bridge.render({ size: 5n, mimeType: 'video/mp4', open: async () => Readable.from(['input']) }, {
        output: join(dir, 'output'), signal: controller.signal,
        recovery: { format: 'bmff', detectedKind: 'probe', inputDigest: digest('input') }, onVerified: value => { proof = value },
      })
      expect(bridge.claim('worker', { tasks: [] })).toBeNull()
      const claim = bridge.claim('worker', capabilities) as { lease: string; task: string; maxOutputBytes: number; mimeType: string }
      expect(claim.task).toBe('video.recovery')
      expect(claim.mimeType).toBe('video/mp4')
      expect(claim.maxOutputBytes).toBe(17)
      expect(() => bridge.taskFor('other', claim.lease)).toThrow()
      expect(Buffer.concat(await (await bridge.input('worker', claim.lease)).toArray()).toString()).toBe('input')
      await expect(bridge.complete({ workerId: 'worker', lease: claim.lease, metadata: { result: { kind: 'NORMAL', mime: 'video/mp4' },
        proof: { digest: digest('out'), bytes: 3 } }, body: Readable.from(['out']) })).rejects.toThrow()
      await bridge.complete({ workerId: 'worker', lease: claim.lease, metadata: { result: { kind: 'NORMAL', mime: 'video/mp4' },
        proof: { digest: digest('input'), bytes: 5 } }, body: Readable.from(['input']) })
      expect(await result).toEqual({ kind: 'NORMAL', mime: 'video/mp4' })
      expect(proof).toEqual({ digest: digest('input'), bytes: 5n })
      expect(await readFile(join(dir, 'output'), 'utf8')).toBe('input')
      expect(() => bridge.renew('worker', claim.lease)).toThrow()
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  test('enforces output bounds and reauthorizes before resolving', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-'))
    try {
      const bridge = new RecoveryBridge()
      const result = bridge.render({ size: 5n, mimeType: 'video/mp4', open: async () => Readable.from(['input']) }, {
        output: join(dir, 'output'), signal: new AbortController().signal,
        recovery: { format: 'bmff', detectedKind: 'probe', inputDigest: digest('input') },
      })
      const claim = bridge.claim('worker', capabilities) as { lease: string }
      const metadata = { result: { kind: 'NORMAL', mime: 'video/mp4' }, proof: { digest: digest('input'), bytes: 5 } }
      const complete = (data: unknown, body: Readable, reauthorize?: () => Promise<void>) => bridge.complete({ workerId: 'worker', lease: claim.lease, metadata: data, body, reauthorize })
      await expect(complete({ ...metadata, result: { kind: 'NORMAL', mime: 'image/png' } }, Readable.from([]))).rejects.toThrow()
      await expect(complete({ ...metadata, proof: { ...metadata.proof, bytes: 18 } }, Readable.from([]))).rejects.toThrow()
      await expect(complete(metadata, Readable.from(['x'.repeat(18)]))).rejects.toThrow()
      bridge.renew('worker', claim.lease)
      await expect(complete({ ...metadata, result: { kind: 'REPAIRED', mime: 'video/mp4' } }, Readable.from(['input']))).rejects.toThrow()
      await expect(complete(metadata, Readable.from(['input']), async () => { throw new Error('revoked') })).rejects.toThrow('revoked')
      await complete(metadata, Readable.from(['input']))
      expect((await result).kind).toBe('NORMAL')
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  test('cancellation invalidates the lease', async () => {
    const bridge = new RecoveryBridge()
    const controller = new AbortController()
    const result = bridge.render({ size: 5n, mimeType: 'video/mp4', open: async () => Readable.from(['input']) }, {
      output: '/unused', signal: controller.signal,
      recovery: { format: 'bmff', detectedKind: 'probe', inputDigest: digest('input') },
    })
    const claim = bridge.claim('worker', capabilities) as { lease: string }
    controller.abort()
    await expect(result).rejects.toThrow()
    expect(() => bridge.renew('worker', claim.lease)).toThrow()
  })

  test('unclaimed work releases capacity after the deadline', async () => {
    const bridge = new RecoveryBridge()
    const result = bridge.render({ size: 5n, mimeType: 'video/mp4', open: async () => Readable.from(['input']) }, {
      output: '/unused', signal: new AbortController().signal,
      recovery: { format: 'bmff', detectedKind: 'probe', inputDigest: digest('input') },
    })
    await expect(result).rejects.toBeInstanceOf(RemoteCapacityError)
    expect(bridge.claim('worker', capabilities)).toBeNull()
  }, 20_000)

  test('independently matches deterministic PNG repairs and rejects unrelated or partial output', async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#123456' } }).png().toBuffer()
    const input = png.subarray(0, png.length - 12)
    const asset = { size: BigInt(input.length), mimeType: 'image/png',
      open: async (start: bigint, end: bigint) => Readable.from([input.subarray(Number(start), Number(end + 1n))]) }
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
    const options = { asset, profile: 'png', inputDigest: hash(input), outputDigest: hash(png), outputBytes: BigInt(png.length), signal: new AbortController().signal }
    expect(await verifyRemoteOutput({ ...options, kind: 'REPAIRED' })).toBe(true)
    expect(await verifyRemoteOutput({ ...options, kind: 'NORMAL' })).toBe(false)
    expect(await verifyRemoteOutput({ ...options, kind: 'PARTIAL' })).toBe(false)
    expect(await verifyRemoteOutput({ ...options, kind: 'REPAIRED', outputDigest: digest('arbitrary') })).toBe(false)
    expect(await verifyRemoteOutput({ ...options, kind: 'REPAIRED', inputDigest: digest('wrong') })).toBe(false)
  })

  test('independently matches the WebP RIFF size repair', async () => {
    const output = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#123456' } }).webp().toBuffer()
    const input = Buffer.from(output)
    input.writeUInt32LE(1, 4)
    const asset = { size: BigInt(input.length), mimeType: 'image/webp',
      open: async (start: bigint, end: bigint) => Readable.from([input.subarray(Number(start), Number(end + 1n))]) }
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
    const options = { asset, profile: 'webp', inputDigest: hash(input), outputDigest: hash(output), outputBytes: BigInt(output.length), signal: new AbortController().signal, kind: 'REPAIRED' as const }
    expect(await verifyRemoteOutput(options)).toBe(true)
    expect(await verifyRemoteOutput({ ...options, outputDigest: hash(input) })).toBe(false)
  })
})
