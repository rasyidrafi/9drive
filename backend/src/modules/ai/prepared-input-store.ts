import { randomUUID } from 'node:crypto'
import { Prisma, type AiInputPreparation } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { notWaitingForCompression } from './compression-claim-sql.js'
import { resultSourceVersionSql } from './result-source-sql.js'
import { parsePreparedFrames, preparedVariant } from './prepared-input-policy.js'

const MAX_ATTEMPTS = 3
const PREPARATION_LEASE_MS = 120_000
const RETRY_DELAY_MS = 30_000
const RETENTION_MS = 86_400_000
const ARTIFACT_READ_GRACE_MS = 120_000
const SWEEP_BATCH = 32
const READY_AHEAD_PER_OWNER_TASK = 8

type Ref = Pick<AiInputPreparation, 'id' | 'userId' | 'fileId' | 'sourceVersion'>
type Lease = Ref & { leaseId: string }

function wanted(now: Date, { limitReady = false } = {}) {
  // WHY: An offline task must not fill the whole buffer of another task sharing its variant.
  const capacity = !limitReady ? Prisma.empty : Prisma.sql`
    AND (p.attempt >= ${MAX_ATTEMPTS} OR p.status = 'failed' OR NOT EXISTS (
      SELECT 1 FROM ai_input_preparations ready
      WHERE ready.user_id = p.user_id AND ready.variant = p.variant AND ready.status = 'ready'
        AND EXISTS (SELECT 1 FROM ai_jobs waiting WHERE waiting.input_preparation_id = ready.id
          AND waiting.task = j.task AND waiting.status = 'queued' AND NOT waiting.automatic_revoked)
      LIMIT 1 OFFSET ${READY_AHEAD_PER_OWNER_TASK - 1}))`
  return Prisma.sql`EXISTS (SELECT 1 FROM ai_jobs j
    WHERE j.input_preparation_id = p.id AND j.user_id = p.user_id AND j.file_id = p.file_id
      AND j.source_version = p.source_version AND j.status = 'queued' AND NOT j.automatic_revoked
      AND j.profile_id IS NULL AND ${notWaitingForCompression(now)} ${capacity})`
}

export async function reservePreparation() {
  return await prisma.$transaction(async tx => {
    const now = new Date()
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT p.id FROM ai_input_preparations p
      JOIN files f ON f.id = p.file_id AND f.user_id = p.user_id
      JOIN users u ON u.id = p.user_id AND u.status = 'active' AND u.role = 'admin'
      JOIN connected_accounts a ON a.id = f.connected_account_id AND a.user_id = f.user_id AND a.status = 'connected'
      WHERE p.status IN ('pending', 'preparing', 'failed') AND p.available_at <= ${now}
        AND f.status = 'active' AND f.deleted_at IS NULL AND f.provider = 's3'
        AND f.pending_sha256 IS NULL AND f.mime_type = 'image/webp' AND ${wanted(now, { limitReady: true })}
      ORDER BY p.available_at, p.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED`
    const next = rows.at(0)
    if (!next) return null
    const current = await tx.aiInputPreparation.findUniqueOrThrow({ where: next })
    if (current.status === 'failed' || current.attempt >= MAX_ATTEMPTS) {
      await failPreparation(tx, current)
      return null
    }
    const leaseId = randomUUID()
    await tx.aiInputPreparation.update({ where: next, data: {
      status: 'preparing', leaseId, availableAt: new Date(now.getTime() + PREPARATION_LEASE_MS), attempt: { increment: 1 },
    } })
    return { ...current, leaseId, attempt: current.attempt + 1 }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

function leased({ id, leaseId, userId, fileId, sourceVersion }: Lease) {
  return { id, leaseId, userId, fileId, sourceVersion, status: 'preparing', availableAt: { gt: new Date() } }
}

export async function preparationWanted(ref: Lease) {
  const now = new Date()
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT p.id FROM ai_input_preparations p JOIN files f ON f.id = p.file_id AND f.user_id = p.user_id
    JOIN users u ON u.id = p.user_id AND u.status = 'active' AND u.role = 'admin'
    WHERE p.id = ${ref.id} AND p.lease_id = ${ref.leaseId} AND p.status = 'preparing' AND p.available_at > ${now}
      AND f.status = 'active' AND f.deleted_at IS NULL AND f.pending_sha256 IS NULL
      AND p.source_version = ${resultSourceVersionSql()} AND ${wanted(now)}`
  return rows.length > 0
}

export async function recordPreparationDispatch(ref: Lease, id: string | null) {
  const { count } = await prisma.aiInputPreparation.updateMany({ where: leased(ref), data: { processingJobId: id } })
  return count === 1
}

export async function publishPreparation(ref: Lease, { id, sourceProof, frames }: {
  id: string; sourceProof: string; frames: NonNullable<ReturnType<typeof parsePreparedFrames>>
}) {
  const now = new Date()
  const count = await prisma.$executeRaw`
    UPDATE ai_input_preparations p JOIN files f ON f.id = p.file_id AND f.user_id = p.user_id
    JOIN users u ON u.id = p.user_id AND u.status = 'active' AND u.role = 'admin'
    JOIN connected_accounts a ON a.id = f.connected_account_id AND a.user_id = f.user_id AND a.status = 'connected'
    SET p.status = 'ready', p.frames = CAST(${JSON.stringify(frames)} AS JSON), p.source_proof = ${sourceProof},
      p.lease_id = NULL, p.updated_at = ${now}
    WHERE p.id = ${ref.id} AND p.user_id = ${ref.userId} AND p.file_id = ${ref.fileId}
      AND p.source_version = ${ref.sourceVersion} AND p.source_version = ${resultSourceVersionSql()}
      AND p.status = 'preparing' AND p.available_at > ${now} AND p.lease_id = ${ref.leaseId} AND p.processing_job_id = ${id}
      AND f.status = 'active' AND f.deleted_at IS NULL AND f.pending_sha256 IS NULL AND ${wanted(now)}`
  return count === 1
}

async function abandonAttempt(tx: Prisma.TransactionClient, id: string | null) {
  if (id === null) return
  const now = new Date()
  // WHY: Another lease may still be using a short-lived signed GET from this bundle.
  await tx.privateArtifact.updateMany({ where: { attemptKind: 'processing', attemptId: id, abandonedAt: null, reclaimClaimedAt: null },
    data: { abandonedAt: now, reclaimAfter: new Date(now.getTime() + ARTIFACT_READ_GRACE_MS) } })
}

export async function abandonPreviousPreparation(id: string) {
  await abandonAttempt(prisma, id)
}

async function failPreparation(tx: Prisma.TransactionClient, row: AiInputPreparation) {
  await abandonAttempt(tx, row.processingJobId)
  await tx.aiInputPreparation.update({ where: { id: row.id }, data: {
    status: 'failed', leaseId: null, processingJobId: null, frames: Prisma.DbNull, sourceProof: null,
  } })
  await tx.aiJob.updateMany({ where: { inputPreparationId: row.id, userId: row.userId, fileId: row.fileId,
    sourceVersion: row.sourceVersion, status: 'queued', automaticRevoked: false },
    data: { status: 'failed', errorCode: 'AI_PREPARATION_FAILED' } })
}

export async function retryPreparation(ref: Lease) {
  await prisma.aiInputPreparation.updateMany({ where: leased(ref), data: {
    status: 'pending', leaseId: null, availableAt: new Date(Date.now() + RETRY_DELAY_MS),
  } })
}

export async function loadPreparedInput({ id, userId, fileId, sourceVersion, task }: Ref & { task: string }) {
  const variant = preparedVariant(task)
  if (variant === undefined) return null
  const row = await prisma.aiInputPreparation.findFirst({ where: { id, userId, fileId, sourceVersion, variant, status: 'ready' },
    select: { frames: true, processingJobId: true, sourceProof: true } })
  if (!row) return null
  const frames = row.processingJobId !== null && row.sourceProof !== null
    ? parsePreparedFrames({ value: row.frames, processingJobId: row.processingJobId, variant }) : null
  return { ...row, frames }
}

export async function invalidatePreparedInput({ id, userId, fileId, sourceVersion, processingJobId }: Ref & { processingJobId: string | null }) {
  await prisma.aiInputPreparation.updateMany({ where: { id, userId, fileId, sourceVersion, processingJobId, status: 'ready' },
    data: { status: 'pending', frames: Prisma.DbNull, sourceProof: null, availableAt: new Date() } })
}

export async function sweepPreparedInputs() {
  const inactive = { none: { status: { in: ['queued', 'leased'] }, automaticRevoked: false } }
  const where = { updatedAt: { lte: new Date(Date.now() - RETENTION_MS) }, jobs: inactive }
  await prisma.$transaction(async tx => {
    const rows = await tx.aiInputPreparation.findMany({ where, orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: SWEEP_BATCH, select: { id: true, processingJobId: true } })
    for (const row of rows) {
      const { count } = await tx.aiInputPreparation.deleteMany({ where: { ...where, ...row } })
      if (count) await abandonAttempt(tx, row.processingJobId)
    }
  })
}
