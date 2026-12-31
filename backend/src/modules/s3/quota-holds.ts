import { randomUUID } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'

// WHY: 'clip' rows are planned worker-uploaded staged objects (<=4MiB
// WHY: each); excluding them let planClip reserve repeatedly against the
// WHY: same free bytes and overcommit the account.
export function compressionHolds() {
  return { state: { in: ['uploading', 'staged', 'promote', 'clip'] } }
}

export async function requestQuotaRefresh(tx: Prisma.TransactionClient, accountId: string) {
  const revision = randomUUID()
  await tx.compressionQuotaRefresh.upsert({
    where: { accountId },
    create: { accountId, revision, nextCheck: new Date() },
    update: { revision },
  })
}

// WHY: Repeated clicks must not invalidate an in-flight audit or bypass failure cooldown.
export async function queueQuotaAudit(tx: Prisma.TransactionClient, accountId: string) {
  await tx.compressionQuotaRefresh.createMany({ data: [{ accountId, revision: randomUUID() }], skipDuplicates: true })
}

export class QuotaHoldSnapshotChangedError extends Error {
  constructor() {
    super('Quota hold snapshot changed during scan.')
    this.name = 'QuotaHoldSnapshotChangedError'
  }
}

export async function loadQuotaHoldKeys(accountId: string) {
  const held = await prisma.compressionObject.findMany({
    where: { accountId, ...compressionHolds() }, select: { objectId: true },
  })
  const uploads = await prisma.$queryRaw<{ objectId: string | null }[]>`SELECT JSON_UNQUOTE(JSON_EXTRACT(s3_parts, '$.key')) AS objectId
    FROM upload_sessions WHERE target_connected_account_id = ${accountId} AND status IN ('s3_multipart', 's3_busy')`
  const keys = new Set(held.map(item => item.objectId))
  for (const upload of uploads) if (upload.objectId !== null) keys.add(upload.objectId)
  return keys
}

export function sameQuotaHoldKeys(left: ReadonlySet<string>, right: ReadonlySet<string>) {
  if (left.size !== right.size) return false
  for (const key of left) if (!right.has(key)) return false
  return true
}
