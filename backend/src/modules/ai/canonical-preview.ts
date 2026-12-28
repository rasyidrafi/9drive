import { createHash } from 'node:crypto'
import type { Prisma, PrismaClient } from '@prisma/client'
import { frameDigest, MAX_PREVIEW_BYTES } from './input-rendition.js'
import { resultSourceVersion } from './result-source.js'

export const CANONICAL_PREVIEW_TTL_MS = 86_400_000
export const CANONICAL_PREVIEW_OWNER_QUOTA_BYTES = 67_108_864

const RIFF_HEADER_BYTES = 12
const WEBP_OFFSET = 8
const DEFAULT_SWEEP = 500
const MAX_SWEEP = 1000

export type CanonicalPreviewKey = {
  userId: string
  fileId: string
  sourceVersion: string
  proof: string
  digest: string
}

type Database = PrismaClient
type Tx = Prisma.TransactionClient

export { resultSourceVersion as canonicalSourceVersion }

function versionHash(version: string): string {
  return createHash('sha256').update(version, 'utf8').digest('hex')
}

function validDigest(digest: string): boolean {
  return /^[0-9a-f]{64}$/.test(digest)
}

function validWebp(bytes: Buffer): boolean {
  return bytes.length >= RIFF_HEADER_BYTES && bytes.length <= MAX_PREVIEW_BYTES &&
    bytes.toString('latin1', 0, 'RIFF'.length) === 'RIFF' && bytes.toString('latin1', WEBP_OFFSET, RIFF_HEADER_BYTES) === 'WEBP'
}

export function canonicalIdentity(key: CanonicalPreviewKey) {
  return { userId: key.userId, fileId: key.fileId, sourceVersion: versionHash(JSON.stringify([key.sourceVersion, key.proof])), digest: key.digest }
}

async function lockOwner(tx: Tx, userId: string): Promise<boolean> {
  const owners = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`
  return owners.length > 0
}

async function makeRoom(tx: Tx, { userId, size, now }: { userId: string; size: number; now: Date }): Promise<void> {
  await tx.aiCanonicalPreview.deleteMany({ where: { userId, expiresAt: { lte: now } } })
  const aggregate = await tx.aiCanonicalPreview.aggregate({ where: { userId }, _sum: { sizeBytes: true } })
  let total = aggregate._sum.sizeBytes ?? 0
  while (total + size > CANONICAL_PREVIEW_OWNER_QUOTA_BYTES) {
    const oldest = await tx.aiCanonicalPreview.findFirst({ where: { userId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, sizeBytes: true } })
    if (!oldest) throw new Error('Canonical preview quota accounting failed')
    await tx.aiCanonicalPreview.delete({ where: { id: oldest.id } })
    total -= oldest.sizeBytes
  }
}

export async function putCanonicalPreview(db: Database, input: CanonicalPreviewKey & { bytes: Buffer; jobId: string; leaseHash: string }): Promise<boolean> {
  if (!validDigest(input.digest) || !validWebp(input.bytes) || frameDigest(input.bytes) !== input.digest) return false
  const key = canonicalIdentity(input)
  return await db.$transaction(async (tx) => {
    if (!await lockOwner(tx, input.userId)) return false
    const sources = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM files WHERE id = ${input.fileId} AND user_id = ${input.userId}
      AND status = 'active' FOR SHARE`
    if (!sources.length) return false
    const file = await tx.file.findFirst({ where: { id: input.fileId, userId: input.userId, status: 'active', deletedAt: null } })
    if (!file || resultSourceVersion(file) !== input.sourceVersion) return false
    // WHY: This is staging before result publication. Lock the exact lease and owner profile through persistence.
    const live = await tx.$queryRaw<{ id: string }[]>`
      SELECT j.id FROM ai_jobs j JOIN ai_owner_profiles p ON p.user_id = j.user_id AND p.profile_id = j.profile_id
      WHERE j.id = ${input.jobId} AND j.user_id = ${input.userId} AND j.file_id = ${input.fileId}
      AND j.task = 'face.analysis' AND j.status = 'leased' AND j.source_version = ${resultSourceVersion(file)}
      AND p.disposition = 'available' AND p.scope_epoch = j.scope_epoch
      AND j.automatic_revoked = FALSE AND j.lease_hash = ${input.leaseHash}
      AND j.lease_expires_at > UTC_TIMESTAMP(3) FOR UPDATE`
    if (!live.length) return false
    const now = new Date()
    await tx.aiCanonicalPreview.deleteMany({ where: key })
    await makeRoom(tx, { userId: input.userId, size: input.bytes.length, now })
    await tx.aiCanonicalPreview.create({ data: { ...key, bytes: Uint8Array.from(input.bytes), sizeBytes: input.bytes.length, createdAt: now, expiresAt: new Date(now.getTime() + CANONICAL_PREVIEW_TTL_MS) } })
    return true
  })
}

export async function getCanonicalPreview(db: Database, key: CanonicalPreviewKey): Promise<Buffer | null> {
  if (!validDigest(key.digest)) return null
  const row = await db.aiCanonicalPreview.findFirst({
    where: { ...canonicalIdentity(key), expiresAt: { gt: new Date() }, file: { userId: key.userId, status: 'active', deletedAt: null } },
    select: { bytes: true, sizeBytes: true },
  })
  if (!row) return null
  const bytes = Buffer.from(row.bytes)
  return row.sizeBytes === bytes.length && validWebp(bytes) && frameDigest(bytes) === key.digest ? bytes : null
}

export async function purgeCanonicalPreviews(db: Database, options: { userId: string; fileId?: string }): Promise<number> {
  return await db.$transaction(async (tx) => {
    if (!await lockOwner(tx, options.userId)) return 0
    const result = await tx.aiCanonicalPreview.deleteMany({ where: options })
    return result.count
  })
}

export async function sweepCanonicalPreviews(db: Database, options: { now?: Date; limit?: number } = {}): Promise<number> {
  const limit = options.limit ?? DEFAULT_SWEEP
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SWEEP) throw new RangeError('Invalid sweep limit')
  const now = options.now ?? new Date()
  const rows = await db.aiCanonicalPreview.findMany({ where: { expiresAt: { lte: now } }, orderBy: { expiresAt: 'asc' }, take: limit, select: { id: true } })
  if (!rows.length) return 0
  const result = await db.aiCanonicalPreview.deleteMany({ where: { id: { in: rows.map((row) => row.id) }, expiresAt: { lte: now } } })
  return result.count
}
