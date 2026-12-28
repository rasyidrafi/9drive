import { test } from 'bun:test'
import assert from 'node:assert/strict'
import type { PrismaClient } from '@prisma/client'
import sharp from 'sharp'
import { frameDigest } from '../../src/modules/ai/input-rendition.js'
import {
  CANONICAL_PREVIEW_OWNER_QUOTA_BYTES,
  canonicalSourceVersion,
  getCanonicalPreview,
  putCanonicalPreview,
  purgeCanonicalPreviews,
  sweepCanonicalPreviews,
  webpDimensions,
} from '../../src/modules/ai/canonical-preview.js'

const bytes = Buffer.from('524946460400000057454250', 'hex')
const file = { id: 'file', userId: 'owner', mimeType: 'image/jpeg', updatedAt: new Date(),
  connectedAccountId: 'account', provider: 's3', providerFileId: 'source', sizeBytes: 12n, checksum: null,
  compressedVersion: null } as import('@prisma/client').File
const key = { proof: 'verified-version', jobId: 'job', leaseHash: 'lease', userId: 'owner', fileId: 'file', sourceVersion: canonicalSourceVersion(file), digest: frameDigest(bytes) }

test('reads scope owner, file, source and expiry and reject corrupt bytes', async () => {
  let query: any
  let stored = bytes
  const db = { aiCanonicalPreview: { findFirst: async (args: unknown) => { query = args; return { bytes: stored, sizeBytes: stored.length } } } } as unknown as PrismaClient
  assert.deepEqual(await getCanonicalPreview(db, key), bytes)
  assert.equal(query.where.userId, key.userId)
  assert.equal(query.where.file.userId, key.userId)
  assert.notEqual(query.where.sourceVersion, key.sourceVersion)
  assert.ok(query.where.expiresAt.gt instanceof Date)
  stored = Buffer.from('524946460400000057454251', 'hex')
  assert.equal(await getCanonicalPreview(db, key), null)
  assert.equal(await getCanonicalPreview(db, { ...key, digest: 'invalid' }), null)
})

test('writes validate bytes and ownership, evict under owner lock, and expire', async () => {
  const events: string[] = []
  let created: any
  let owned = true
  let live = true
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray) => {
      events.push('lock')
      if (sql.join('').includes('FROM ai_jobs')) {
        assert.match(sql.join(''), /p\.scope_epoch = j\.scope_epoch/)
        assert.match(sql.join(''), /p\.disposition = 'available'/)
        if (!live) return []
      }
      return [{ id: key.userId }]
    },
    file: { findFirst: async () => owned ? file : null },
    aiCanonicalPreview: {
      deleteMany: async () => { events.push('deleteMany'); return { count: 0 } },
      aggregate: async () => ({ _sum: { sizeBytes: CANONICAL_PREVIEW_OWNER_QUOTA_BYTES } }),
      findFirst: async () => ({ id: 'old', sizeBytes: bytes.length }),
      delete: async () => { events.push('evict') },
      create: async ({ data }: any) => { events.push('create'); created = data },
    },
  }
  const db = { $transaction: async (fn: any) => fn(tx) } as unknown as PrismaClient
  assert.equal(await putCanonicalPreview(db, { ...key, bytes: Buffer.from('bad') }), false)
  assert.equal(events.length, 0)
  assert.equal(await putCanonicalPreview(db, { ...key, bytes }), true)
  assert.equal(events[0], 'lock')
  assert.ok(events.indexOf('evict') < events.indexOf('create'))
  assert.ok(created.expiresAt > created.createdAt)
  live = false
  const writes = events.filter(event => event === 'create').length
  assert.equal(await putCanonicalPreview(db, { ...key, bytes }), false)
  assert.equal(events.filter(event => event === 'create').length, writes)
  owned = false
  assert.equal(await putCanonicalPreview(db, { ...key, bytes }), false)
})

test('purges by owner and optional file; sweep is bounded and rechecks expiry', async () => {
  let where: any
  const delegate = {
    deleteMany: async (args: any) => { where = args.where; return { count: 1 } },
    findMany: async () => [{ id: 'expired' }],
  }
  const tx = { $queryRaw: async () => [{ id: key.userId }], aiCanonicalPreview: delegate }
  const db = { $transaction: async (fn: any) => fn(tx), aiCanonicalPreview: delegate } as unknown as PrismaClient
  assert.equal(await purgeCanonicalPreviews(db, { userId: key.userId, fileId: key.fileId }), 1)
  assert.deepEqual(where, { userId: key.userId, fileId: key.fileId })
  const now = new Date()
  assert.equal(await sweepCanonicalPreviews(db, { now, limit: 1 }), 1)
  assert.deepEqual(where, { id: { in: ['expired'] }, expiresAt: { lte: now } })
  await assert.rejects(sweepCanonicalPreviews(db, { limit: 1001 }), RangeError)
})

test('reads exact encoded WebP dimensions from lossless, lossy and alpha chunks', async () => {
  const lossless = await sharp({ create: { width: 40, height: 30, channels: 3, background: 'green' } })
    .webp({ lossless: true }).toBuffer()
  assert.deepEqual(webpDimensions(lossless), { width: 40, height: 30 })
  const lossy = await sharp({ create: { width: 33, height: 21, channels: 3, background: 'red' } })
    .webp({ lossless: false }).toBuffer()
  assert.deepEqual(webpDimensions(lossy), { width: 33, height: 21 })
  const alpha = await sharp({ create: { width: 20, height: 10, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } } })
    .webp().toBuffer()
  assert.deepEqual(webpDimensions(alpha), { width: 20, height: 10 })
  assert.equal(webpDimensions(bytes), null, 'a header without a coded chunk has no dimensions')
})
