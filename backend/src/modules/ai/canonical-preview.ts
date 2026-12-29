import { createHash } from 'node:crypto'
import { Prisma, type PrismaClient } from '@prisma/client'
import { MAX_PREVIEW_BYTES } from './input-rendition.js'
import type { WebpReceipt } from './still-preview-remote.js'
import { resultSourceVersion } from './result-source.js'

export const CANONICAL_PREVIEW_TTL_MS = 86_400_000
export const CANONICAL_PREVIEW_OWNER_QUOTA_BYTES = 67_108_864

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

function validReceipt(frame: Omit<WebpReceipt, 'mime'> & { mime: string }): boolean {
  return validDigest(frame.digest) && frame.mime === 'image/webp' && Number.isSafeInteger(frame.bytes) &&
    frame.bytes > 0 && frame.bytes <= MAX_PREVIEW_BYTES &&
    /^\.9drive-private\/processing\/[a-f0-9-]{36}\/frame-\d{1,2}\.webp\/[a-f0-9]{64}$/.test(frame.key) &&
    frame.key.endsWith(`/${frame.digest}`)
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

type StageCanvas = WebpReceipt
type StageCanvases = Omit<CanonicalPreviewKey, 'digest'> & {
  jobId: string; leaseHash: string; frames: readonly StageCanvas[]; bind?: (tx: Tx) => Promise<boolean>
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
  if (input.frames.length === 0 || !input.frames.every(validReceipt)) return false
  // WHY: A manifest must never commit without all its canvases, including on crash or retry.
  return await db.$transaction(async tx => {
    if (!await lockCanvasSource(tx, input) || (input.bind !== undefined && !await input.bind(tx))) return false
    const now = new Date()
    const frames = [...new Map(input.frames.map(frame => [frame.digest, frame])).values()]
    const rows = frames.map(({ digest, bytes, key }) => ({
      ...canonicalIdentity({ ...input, digest }), objectKey: key, sizeBytes: bytes,
      createdAt: now, expiresAt: new Date(now.getTime() + CANONICAL_PREVIEW_TTL_MS),
    }))
    const { userId, fileId, sourceVersion } = canonicalIdentity({ ...input, digest: '' })
    await tx.aiCanonicalPreview.deleteMany({ where: { userId, fileId, sourceVersion, digest: { in: rows.map(row => row.digest) } } })
    await makeRoom(tx, { userId, size: rows.reduce((size, row) => size + row.sizeBytes, 0), now })
    await tx.aiCanonicalPreview.createMany({ data: rows })
    return true
  })
}

// WHY: A saved observation is bound to the digest of the exact canvas used for inference.
export async function getPublishedCanonicalPreview(db: Database, { userId, fileId, digest }: {
  userId: string; fileId: string; digest: string
}): Promise<WebpReceipt | null> {
  if (!validDigest(digest)) return null
  const row = await db.aiCanonicalPreview.findFirst({
    where: { userId, fileId, digest, file: { userId, status: 'active', deletedAt: null } },
    orderBy: { createdAt: 'desc' }, select: { digest: true, objectKey: true, sizeBytes: true },
  })
  if (!row || row.digest !== digest) return null
  const receipt = { key: row.objectKey, digest, bytes: row.sizeBytes, mime: 'image/webp' } as const
  return validReceipt(receipt) ? receipt : null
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
