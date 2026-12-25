import { timingSafeEqual } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { workerTransaction } from '../workers/runtime.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { leaseDigest, mediaGrants, type MediaTask, type WorkerIdentity } from './types.js'

const active = { status: 'active', managedKey: null, user: { status: 'active', role: 'admin' } }
function denied(): never {
  throw new HttpError(401, 'MEDIA_AUTH_INVALID', 'Media worker authentication failed.')
}

export async function authenticate(token: string): Promise<WorkerIdentity> {
  const secret = process.env.MEDIA_WORKER_TOKEN
  if (!secret || secret.length < 32 || !token || token.length > 512) denied()
  const credentialHash = leaseDigest(token)
  if (timingSafeEqual(Buffer.from(credentialHash), Buffer.from(leaseDigest(secret)))) {
    return { id: 'builtin', userId: null }
  }
  const row = await prisma.registeredWorker.findFirst({ where: { ...active, credentialHash },
    select: { id: true, userId: true, grants: true } })
  if (!row || !mediaGrants(row.grants).length || row.id === 'builtin') denied()
  return { id: row.id, userId: row.userId }
}

export async function assertWorker(tx: Prisma.TransactionClient, worker: WorkerIdentity, task: MediaTask) {
  if (worker.id === 'builtin' && worker.userId === null) return
  if (!worker.userId) denied()
  const row = await tx.registeredWorker.findFirst({ where: { ...active, id: worker.id, userId: worker.userId },
    select: { grants: true, credentialHash: true } })
  if (!row?.credentialHash || !mediaGrants(row.grants).includes(task)) denied()
}

let builtin = { since: 0, timestamp: 0, capacity: 0, formats: [] as string[] }
export function builtinStatus() {
  return { onlineSince: builtin.since ? new Date(builtin.since).toISOString() : null, online: Date.now() - builtin.timestamp < 45_000, capacity: builtin.capacity, formats: [...builtin.formats],
    lastSeenAt: builtin.timestamp ? new Date(builtin.timestamp).toISOString() : null }
}
export async function heartbeat(worker: WorkerIdentity, capacity: number, formats: string[]) {
  if (worker.id === 'builtin' && worker.userId === null) {
    const now = Date.now()
    builtin = { since: now - builtin.timestamp >= 45_000 ? now : builtin.since, timestamp: now, capacity, formats: [...formats] }
    return
  }
  if (!worker.userId) denied()
  const userId = worker.userId
  await workerTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM workers WHERE id = ${worker.id} FOR UPDATE`
    const row = await tx.registeredWorker.findFirst({ where: { ...active, id: worker.id, userId },
      select: { mediaHeartbeatAt: true, mediaOnlineSince: true, grants: true, credentialHash: true } })
    if (!row?.credentialHash || !mediaGrants(row.grants).length) denied()
    const now = new Date()
    const fresh = row.mediaHeartbeatAt && now.getTime() - row.mediaHeartbeatAt.getTime() < 45_000
    await tx.registeredWorker.update({ where: { id: worker.id }, data: {
      lastSeenAt: now, mediaHeartbeatAt: now, mediaOnlineSince: fresh ? row.mediaOnlineSince ?? now : now,
      mediaCapacity: capacity, mediaFormats: formats,
    } })
  })
}
