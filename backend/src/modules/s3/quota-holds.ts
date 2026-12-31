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

// WHY: Refresh clicks for the same snapshot must not invalidate an in-flight audit.
export async function queueQuotaAudit(tx: Prisma.TransactionClient, accountId: string) {
  await tx.compressionQuotaRefresh.createMany({ data: [{ accountId, revision: randomUUID() }], skipDuplicates: true })
}

// WHY: A complete object can be visible to LIST before publication releases its reservation.
export async function reservedKeys(accountId: string, page: { Key?: string }[]) {
  const keys = page.flatMap(({ Key }) => Key === undefined ? [] : [Key])
  if (!keys.length) return new Set<string>()
  const held = await prisma.compressionObject.findMany({
    where: { accountId, ...compressionHolds(), objectId: { in: keys } }, select: { objectId: true },
  })
  const uploads = await prisma.$queryRaw<{ objectId: string | null }[]>`SELECT JSON_UNQUOTE(JSON_EXTRACT(s3_parts, '$.key')) AS objectId
    FROM upload_sessions WHERE target_connected_account_id = ${accountId} AND status IN ('s3_multipart', 's3_busy')`
  const reserved = new Set(held.map(item => item.objectId))
  for (const upload of uploads) if (upload.objectId !== null) reserved.add(upload.objectId)
  return reserved
}
