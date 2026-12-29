import { test } from 'bun:test'
import assert from 'node:assert/strict'
import type { PrismaClient } from '@prisma/client'
import sharp from 'sharp'
import { frameDigest } from '../../src/modules/ai/input-rendition.js'
import {
  CANONICAL_PREVIEW_OWNER_QUOTA_BYTES,
  canonicalSourceVersion,
  getPublishedCanonicalPreview,
  putCanonicalPreviews,
  purgeCanonicalPreviews,
  sweepCanonicalPreviews,
} from '../../src/modules/ai/canonical-preview.js'

const bytes = Buffer.from('524946460400000057454250', 'hex')
const file = { id: 'file', userId: 'owner', mimeType: 'image/jpeg', updatedAt: new Date(),
  connectedAccountId: 'account', provider: 's3', providerFileId: 'source', sizeBytes: 12n, checksum: null,
  compressedVersion: null } as import('@prisma/client').File
const key = { proof: 'verified-version', jobId: 'job', leaseHash: 'lease', userId: 'owner', fileId: 'file', sourceVersion: canonicalSourceVersion(file), digest: frameDigest(bytes) }

const receipt = { key: `.9drive-private/processing/11111111-2222-4333-8444-555555555555/frame-0.webp/${key.digest}`,
  digest: key.digest, bytes: bytes.length, mime: 'image/webp' as const }

test('published lookup scopes owner and file and rejects malformed receipts', async () => {
  let query: any
  let row: any = { digest: key.digest, objectKey: receipt.key, sizeBytes: receipt.bytes }
  const db = { aiCanonicalPreview: { findFirst: async (args: unknown) => { query = args; return row } } } as unknown as PrismaClient
  assert.deepEqual(await getPublishedCanonicalPreview(db, key), receipt)
  assert.deepEqual(query.where, { userId: key.userId, fileId: key.fileId, digest: key.digest,
    file: { userId: key.userId, status: 'active', deletedAt: null } })
  for (const invalid of [
    { ...row, digest: 'f'.repeat(64) }, { ...row, objectKey: 'original-object' },
    { ...row, objectKey: row.objectKey.replace(key.digest, 'f'.repeat(64)) },
    { ...row, sizeBytes: 0 }, { ...row, sizeBytes: 2_097_153 }, null,
  ]) {
    row = invalid
    assert.equal(await getPublishedCanonicalPreview(db, key), null)
  }
  assert.equal(await getPublishedCanonicalPreview(db, { ...key, digest: 'invalid' }), null)
})

test('writes validate receipts and ownership, evict under owner lock, and expire', async () => {
  const events: string[] = []
  let created: any
  let owned = true
  let live = true
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray) => {
      events.push('lock')
      if (sql.join('').includes('SUM(c.size_bytes)')) return [{ bytes: BigInt(CANONICAL_PREVIEW_OWNER_QUOTA_BYTES) }]
      if (sql.join('').includes('SELECT c.id')) return [{ id: 'old', sizeBytes: bytes.length }]
      if (sql.join('').includes('FROM ai_jobs')) {
        assert.match(sql.join(''), /p\.scope_epoch = j\.scope_epoch/)
        assert.match(sql.join(''), /p\.disposition = 'available'/)
        assert.match(sql.join(''), /j\.automatic_revoked = FALSE/)
        assert.match(sql.join(''), /j\.lease_expires_at > UTC_TIMESTAMP/)
        assert.match(sql.join(''), /j\.lease_hash =/)
        if (!live) return []
      }
      return [{ id: key.userId }]
    },
    $executeRaw: async (sql: TemplateStringsArray) => {
      events.push(sql.join('').includes('WHERE c.id =') ? 'evict' : 'expired')
      return 1
    },
    file: { findFirst: async () => owned ? file : null },
    aiCanonicalPreview: {
      deleteMany: async () => { events.push('deleteMany'); return { count: 0 } },
      createMany: async ({ data }: any) => { events.push('create'); created = data[0] },
    },
  }
  const db = { $transaction: async (fn: any) => fn(tx) } as unknown as PrismaClient
  for (const invalid of [{ ...receipt, key: 'original-object' }, { ...receipt, digest: 'f'.repeat(64) },
    { ...receipt, bytes: 0 }, { ...receipt, bytes: 2_097_153 }, { ...receipt, mime: 'image/jpeg' },
    { ...receipt, bytes: 1.5 }]) {
    assert.equal(await putCanonicalPreviews(db, { ...key, frames: [invalid] } as never), false)
    assert.equal(events.length, 0)
  }
  assert.equal(await putCanonicalPreviews(db, { ...key, frames: [receipt] }), true)
  assert.equal(events[0], 'lock')
  assert.ok(events.indexOf('evict') < events.indexOf('create'))
  assert.ok(created.expiresAt > created.createdAt)
  assert.equal(created.objectKey, receipt.key)
  assert.equal(created.sizeBytes, receipt.bytes)
  assert.equal(created.digest, receipt.digest)
  assert.equal(created.bytes, undefined)
  const writesBeforeBind = events.filter(event => event === 'create').length
  assert.equal(await putCanonicalPreviews(db, { ...key, frames: [receipt], bind: async () => false }), false)
  assert.equal(events.filter(event => event === 'create').length, writesBeforeBind)
  live = false
  const writes = events.filter(event => event === 'create').length
  assert.equal(await putCanonicalPreviews(db, { ...key, frames: [receipt] }), false)
  assert.equal(events.filter(event => event === 'create').length, writes)
  owned = false
  assert.equal(await putCanonicalPreviews(db, { ...key, frames: [receipt] }), false)
})

test('purges deleted data by owner and file; eviction checks both active leases and published references', async () => {
  let where: any
  const statements: string[] = []
  const delegate = { deleteMany: async (args: any) => { where = args.where; return { count: 1 } } }
  const tx = { $queryRaw: async () => [{ id: key.userId }], aiCanonicalPreview: delegate }
  const sql = (parts: TemplateStringsArray, values: any[]) => parts.join(' ') + values.map(value => value?.sql ?? '').join(' ')
  const db = {
    $transaction: async (fn: any) => fn(tx),
    $queryRaw: async (parts: TemplateStringsArray, ...values: any[]) => { statements.push(sql(parts, values)); return [{ id: 'expired' }] },
    $executeRaw: async (parts: TemplateStringsArray, ...values: any[]) => { statements.push(sql(parts, values)); return 1 },
  } as unknown as PrismaClient
  assert.equal(await purgeCanonicalPreviews(db, { userId: key.userId, fileId: key.fileId }), 1)
  assert.deepEqual(where, { userId: key.userId, fileId: key.fileId })
  assert.equal(await sweepCanonicalPreviews(db, { now: new Date(), limit: 1 }), 1)
  assert.equal(statements.length, 2)
  for (const statement of statements) {
    assert.match(statement, /c\.expires_at <=/)
    assert.match(statement, /JSON_CONTAINS\(r.frame_digests/)
    assert.match(statement, /JSON_CONTAINS\(j.frame_digests/)
    assert.match(statement, /j.status IN \('queued', 'leased', 'failed'\)/)
  }
  await assert.rejects(sweepCanonicalPreviews(db, { limit: 1001 }), RangeError)
})

test('published receipts remain readable past transient expiry', async () => {
  const frame = await sharp({ create: { width: 20, height: 30, channels: 3, background: 'green' } }).webp().toBuffer()
  const digest = frameDigest(frame)
  const objectKey = `.9drive-private/processing/11111111-2222-4333-8444-555555555555/frame-0.webp/${digest}`
  const row = { digest, objectKey, sizeBytes: frame.length, expiresAt: new Date(0) }
  let query: any
  const db = { aiCanonicalPreview: { findFirst: async (args: unknown) => { query = args; return row } } } as unknown as PrismaClient
  assert.deepEqual(await getPublishedCanonicalPreview(db, { ...key, digest }),
    { key: objectKey, digest, bytes: frame.length, mime: 'image/webp' })
  assert.equal(query.where.expiresAt, undefined)
})
