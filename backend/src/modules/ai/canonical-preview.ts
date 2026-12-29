import { createHash } from 'node:crypto'
import { Prisma, type PrismaClient } from '@prisma/client'
import { frameDigest, MAX_PREVIEW_BYTES } from './input-rendition.js'
import { resultSourceVersion } from './result-source.js'

export const CANONICAL_PREVIEW_TTL_MS = 86_400_000
export const CANONICAL_PREVIEW_OWNER_QUOTA_BYTES = 67_108_864

const RIFF_HEADER_BYTES = 12
const WEBP_OFFSET = 8
const WEBP_MAX_EDGE = 1536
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

export type PreviewDimensions = { width: number; height: number }

const CHUNK_FOURCC_OFFSET = 12
const CHUNK_SIZE_OFFSET = 16
const CHUNK_DATA_OFFSET = 20
const MIN_CHUNK_HEADER = 8
const MIN_VP8X_CHUNK = 10
const MIN_VP8L_CHUNK = 5
const MIN_VP8_CHUNK = 10
const VP8X_WIDTH_DELTA = 4
const VP8X_HEIGHT_DELTA = 7
const BYTE_DELTA = 1
const VP8_START_DELTA = 3
const VP8_WIDTH_DELTA = 6
const VP8_HEIGHT_DELTA = 8
const VP8X_WIDTH_OFFSET = CHUNK_DATA_OFFSET + VP8X_WIDTH_DELTA
const VP8X_HEIGHT_OFFSET = CHUNK_DATA_OFFSET + VP8X_HEIGHT_DELTA
const VP8L_SIGNATURE_OFFSET = CHUNK_DATA_OFFSET
const VP8L_BITS_OFFSET = CHUNK_DATA_OFFSET + BYTE_DELTA
const VP8L_BITS_DELTA_3 = 3
const VP8_START_OFFSET = CHUNK_DATA_OFFSET + VP8_START_DELTA
const VP8_WIDTH_OFFSET = CHUNK_DATA_OFFSET + VP8_WIDTH_DELTA
const VP8_HEIGHT_OFFSET = CHUNK_DATA_OFFSET + VP8_HEIGHT_DELTA
const VP8L_SIGNATURE = 0x2f
const VP8_START_FIRST = 0x9d
const VP8_START_LAST = 0x2a
const VP8_START_CODE = [VP8_START_FIRST, 0x01, VP8_START_LAST] as const
const VP8_WIDTH_MASK = 0x3fff
const VP8L_WIDTH_HIGH_MASK = 0x3f
const VP8L_HEIGHT_HIGH_MASK = 0x0f
const VP8L_HEIGHT_LOW_MASK = 0xc0
const VP8L_HEIGHT_HIGH_SHIFT = 10
const VP8L_HEIGHT_MID_SHIFT = 2
const VP8L_HEIGHT_LOW_SHIFT = 6
const BYTE_BITS = 8
const ONE = 1

function uint24(bytes: Buffer, offset: number): number {
  return bytes.readUInt8(offset) | (bytes.readUInt8(offset + 1) << BYTE_BITS) |
    (bytes.readUInt8(offset + 2) << (BYTE_BITS * 2))
}

function vp8xDimensions(bytes: Buffer, chunkSize: number): PreviewDimensions | null {
  if (chunkSize < MIN_VP8X_CHUNK) return null
  return { width: uint24(bytes, VP8X_WIDTH_OFFSET) + ONE, height: uint24(bytes, VP8X_HEIGHT_OFFSET) + ONE }
}

function vp8lDimensions(bytes: Buffer, chunkSize: number): PreviewDimensions | null {
  if (chunkSize < MIN_VP8L_CHUNK || bytes.readUInt8(VP8L_SIGNATURE_OFFSET) !== VP8L_SIGNATURE) return null
  const [b0, b1, b2, b3] = [
    bytes.readUInt8(VP8L_BITS_OFFSET), bytes.readUInt8(VP8L_BITS_OFFSET + BYTE_DELTA),
    bytes.readUInt8(VP8L_BITS_OFFSET + 2), bytes.readUInt8(VP8L_BITS_OFFSET + VP8L_BITS_DELTA_3),
  ]
  return {
    width: ONE + (((b1 & VP8L_WIDTH_HIGH_MASK) << BYTE_BITS) | b0),
    height: ONE + (((b3 & VP8L_HEIGHT_HIGH_MASK) << VP8L_HEIGHT_HIGH_SHIFT) |
      (b2 << VP8L_HEIGHT_MID_SHIFT) | ((b1 & VP8L_HEIGHT_LOW_MASK) >> VP8L_HEIGHT_LOW_SHIFT)),
  }
}

function vp8Dimensions(bytes: Buffer, chunkSize: number): PreviewDimensions | null {
  if (chunkSize < MIN_VP8_CHUNK) return null
  const start = VP8_START_CODE.every((value, index) => bytes.readUInt8(VP8_START_OFFSET + index) === value)
  if (!start) return null
  return {
    width: bytes.readUInt16LE(VP8_WIDTH_OFFSET) & VP8_WIDTH_MASK,
    height: bytes.readUInt16LE(VP8_HEIGHT_OFFSET) & VP8_WIDTH_MASK,
  }
}

// DESIGN: Read the exact encoded canvas from the RIFF chunk header; never decode pixels.
export function webpDimensions(bytes: Buffer): PreviewDimensions | null {
  if (bytes.length < CHUNK_DATA_OFFSET + MIN_CHUNK_HEADER) return null
  const chunkSize = bytes.readUInt32LE(CHUNK_SIZE_OFFSET)
  if (chunkSize + CHUNK_DATA_OFFSET > bytes.length) return null
  const fourcc = bytes.toString('latin1', CHUNK_FOURCC_OFFSET, CHUNK_SIZE_OFFSET)
  if (fourcc === 'VP8X') return vp8xDimensions(bytes, chunkSize)
  if (fourcc === 'VP8L') return vp8lDimensions(bytes, chunkSize)
  if (fourcc === 'VP8 ') return vp8Dimensions(bytes, chunkSize)
  return null
}

export type CanonicalPreviewRow = {
  id: string
  sourceVersion: string
  digest: string
  bytes: Uint8Array
  sizeBytes: number
  expiresAt: Date
}

function hasValidDimensions(bytes: Buffer): boolean {
  const dimensions = webpDimensions(bytes)
  return dimensions !== null && dimensions.width >= ONE && dimensions.height >= ONE &&
    dimensions.width <= WEBP_MAX_EDGE && dimensions.height <= WEBP_MAX_EDGE
}

/* WHY: A carried frame must be the exact canvas of the saved rendition:
 * same bytes length, RIFF container, plausible encoded dimensions and exact digest. */
export function verifiedCanonicalFrame(row: CanonicalPreviewRow, now = new Date()): Buffer | null {
  return row.expiresAt.getTime() <= now.getTime() ? null : verifiedFrameBytes(row)
}

export function verifiedFrameBytes(row: Pick<CanonicalPreviewRow, 'digest' | 'bytes' | 'sizeBytes'>): Buffer | null {
  if (!validDigest(row.digest)) return null
  const bytes = Buffer.from(row.bytes)
  if (row.sizeBytes !== bytes.length || !validWebp(bytes) || !hasValidDimensions(bytes)) return null
  return frameDigest(bytes) === row.digest ? bytes : null
}

export function canonicalIdentity(key: CanonicalPreviewKey) {
  return { userId: key.userId, fileId: key.fileId, sourceVersion: versionHash(JSON.stringify([key.sourceVersion, key.proof])), digest: key.digest }
}

async function lockOwner(tx: Tx, userId: string): Promise<boolean> {
  const owners = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`
  return owners.length > 0
}

/* WHY: A retryable job pins its exact canvases through publication; a published result pins them
 * for its lifetime. The TTL and quota only apply to disposable, unreferenced inputs. */
const unreferenced = Prisma.sql`
  NOT EXISTS (
    SELECT 1 FROM ai_results r
    JOIN ai_profiles p ON p.id = r.profile_id AND p.retired_at IS NULL
    JOIN ai_owner_profiles o ON o.user_id = r.user_id AND o.profile_id = r.profile_id AND o.disposition <> 'erasing'
    WHERE r.user_id = c.user_id AND r.file_id = c.file_id AND r.task = 'face.analysis'
      AND JSON_CONTAINS(r.frame_digests, JSON_OBJECT('digest', c.digest))
  ) AND NOT EXISTS (
    SELECT 1 FROM ai_jobs j
    JOIN ai_profiles p ON p.id = j.profile_id AND p.retired_at IS NULL
    JOIN ai_owner_profiles o ON o.user_id = j.user_id AND o.profile_id = j.profile_id AND o.disposition <> 'erasing'
    WHERE j.user_id = c.user_id AND j.file_id = c.file_id AND j.task = 'face.analysis'
      AND j.status IN ('queued', 'leased', 'failed') AND j.automatic_revoked = FALSE
      AND JSON_CONTAINS(j.frame_digests, JSON_OBJECT('digest', c.digest))
  )`

/* DESIGN: Delete exact references and abandoned inputs for files touched by this profile.
 * Clear them after marking that scope erasing; other live scopes still pin shared bytes.
 * Older failed/cancelled jobs may have already cleared their manifests. */
export async function purgeProfileCanonicalPreviews(tx: Tx, { userId, profileId }: {
  userId: string; profileId: string
}): Promise<number> {
  return await tx.$executeRaw`
    DELETE c FROM ai_canonical_previews c WHERE c.user_id = ${userId} AND ${unreferenced}
      AND (EXISTS (SELECT 1 FROM ai_results r WHERE r.user_id = c.user_id AND r.file_id = c.file_id
        AND r.profile_id = ${profileId} AND JSON_CONTAINS(r.frame_digests, JSON_OBJECT('digest', c.digest)))
      OR EXISTS (SELECT 1 FROM ai_jobs j WHERE j.user_id = c.user_id AND j.file_id = c.file_id
        AND j.profile_id = ${profileId}))`
}

async function makeRoom(tx: Tx, { userId, size, now }: { userId: string; size: number; now: Date }): Promise<void> {
  await tx.$executeRaw`DELETE c FROM ai_canonical_previews c
    WHERE c.user_id = ${userId} AND c.expires_at <= ${now} AND ${unreferenced}`
  const budgets = await tx.$queryRaw<{ bytes: bigint }[]>`
    SELECT CAST(COALESCE(SUM(c.size_bytes), 0) AS SIGNED) AS bytes FROM ai_canonical_previews c
    WHERE c.user_id = ${userId} AND ${unreferenced}`
  let total = Number(budgets.at(0)?.bytes ?? 0)
  while (total + size > CANONICAL_PREVIEW_OWNER_QUOTA_BYTES) {
    const candidates = await tx.$queryRaw<{ id: string; sizeBytes: number }[]>`
      SELECT c.id, c.size_bytes AS sizeBytes FROM ai_canonical_previews c
      WHERE c.user_id = ${userId} AND ${unreferenced} ORDER BY c.created_at, c.id LIMIT 1`
    const oldest = candidates.at(0)
    if (oldest === undefined) break
    const removed = await tx.$executeRaw`DELETE c FROM ai_canonical_previews c WHERE c.id = ${oldest.id} AND ${unreferenced}`
    if (!removed) break
    total -= oldest.sizeBytes
  }
}

type StageCanvas = { digest: string; bytes: Buffer }
type StageCanvases = Omit<CanonicalPreviewKey, 'digest'> & {
  jobId: string; leaseHash: string; frames: readonly StageCanvas[]; bind?: (tx: Tx) => Promise<boolean>
}

function canStageCanvas({ digest, bytes }: StageCanvas): boolean {
  return validDigest(digest) && validWebp(bytes) && frameDigest(bytes) === digest
}

async function lockCanvasSource(tx: Tx, input: StageCanvases): Promise<boolean> {
  if (!await lockOwner(tx, input.userId)) return false
  const sources = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM files WHERE id = ${input.fileId} AND user_id = ${input.userId}
    AND status = 'active' FOR SHARE`
  if (!sources.length) return false
  const file = await tx.file.findFirst({ where: { id: input.fileId, userId: input.userId, status: 'active', deletedAt: null } })
  if (!file || resultSourceVersion(file) !== input.sourceVersion) return false
  // WHY: Lock the exact lease and consent scope through manifest and canvas persistence.
  const live = await tx.$queryRaw<{ id: string }[]>`
    SELECT j.id FROM ai_jobs j JOIN ai_owner_profiles p ON p.user_id = j.user_id AND p.profile_id = j.profile_id
    WHERE j.id = ${input.jobId} AND j.user_id = ${input.userId} AND j.file_id = ${input.fileId}
    AND j.task = 'face.analysis' AND j.status = 'leased' AND j.source_version = ${input.sourceVersion}
    AND p.disposition = 'available' AND p.scope_epoch = j.scope_epoch
    AND j.automatic_revoked = FALSE AND j.lease_hash = ${input.leaseHash}
    AND j.lease_expires_at > UTC_TIMESTAMP(3) FOR UPDATE`
  return live.length > 0
}

export async function putCanonicalPreviews(db: Database, input: StageCanvases): Promise<boolean> {
  if (input.frames.length === 0 || !input.frames.every(canStageCanvas)) return false
  // WHY: A manifest must never commit without all its canvases, including on crash or retry.
  return await db.$transaction(async tx => {
    if (!await lockCanvasSource(tx, input) || (input.bind !== undefined && !await input.bind(tx))) return false
    const now = new Date()
    const frames = [...new Map(input.frames.map(frame => [frame.digest, frame])).values()]
    const rows = frames.map(({ digest, bytes }) => ({
      ...canonicalIdentity({ ...input, digest }), bytes: Uint8Array.from(bytes), sizeBytes: bytes.length,
      createdAt: now, expiresAt: new Date(now.getTime() + CANONICAL_PREVIEW_TTL_MS),
    }))
    const { userId, fileId, sourceVersion } = canonicalIdentity({ ...input, digest: '' })
    await tx.aiCanonicalPreview.deleteMany({ where: { userId, fileId, sourceVersion, digest: { in: rows.map(row => row.digest) } } })
    await makeRoom(tx, { userId, size: rows.reduce((size, row) => size + row.sizeBytes, 0), now })
    await tx.aiCanonicalPreview.createMany({ data: rows })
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

/* DESIGN: The caller must have validated the live published observation and its exact
 * frame digest. Provider validators fence input acquisition, not these immutable bytes. */
export async function getPublishedCanonicalPreview(db: Database, { userId, fileId, digest }: {
  userId: string; fileId: string; digest: string
}): Promise<Buffer | null> {
  if (!validDigest(digest)) return null
  const row = await db.aiCanonicalPreview.findFirst({
    where: { userId, fileId, digest, file: { userId, status: 'active', deletedAt: null } },
    orderBy: { createdAt: 'desc' }, select: { digest: true, bytes: true, sizeBytes: true },
  })
  return row === null ? null : verifiedFrameBytes(row)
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
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT c.id FROM ai_canonical_previews c
    WHERE c.expires_at <= ${now} AND ${unreferenced} ORDER BY c.expires_at, c.id LIMIT ${limit}`
  if (!rows.length) return 0
  return await db.$executeRaw`DELETE c FROM ai_canonical_previews c
    WHERE c.id IN (${Prisma.join(rows.map(row => row.id))}) AND c.expires_at <= ${now} AND ${unreferenced}`
}
