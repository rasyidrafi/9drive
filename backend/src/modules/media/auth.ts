import { HTTP } from '../../utils/http-status.js'
import type { Prisma } from '@prisma/client'
import { workerTransaction } from '../workers/runtime.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { leaseDigest, mediaGrants, type MediaTask, type WorkerIdentity } from './types.js'
import type { ProcessingResources } from '../workers/host-resources.js'
import { Prisma as PrismaValues } from '@prisma/client'

const active = { status: 'active', managedKey: null, user: { status: 'active' } }
const MAX_TOKEN_LENGTH = 512
export const MEDIA_HEARTBEAT_FRESH_MS = 45_000

function denied(): never {
  throw new HttpError(HTTP.UNAUTHORIZED, 'MEDIA_AUTH_INVALID', 'Media worker authentication failed.')
}

export async function authenticate(token: string): Promise<WorkerIdentity> {
  if (token === '' || token.length > MAX_TOKEN_LENGTH) denied()
  const credentialHash = leaseDigest(token)
  const row = await prisma.registeredWorker.findFirst({ where: { ...active, credentialHash },
    select: { id: true, userId: true, grants: true, credentialHash: true } })
  if (!row || row.credentialHash !== credentialHash || mediaGrants(row.grants).length === 0 || row.id === 'builtin' || row.id === '00000000-0000-4000-8000-000000000002') denied()
  return { id: row.id, userId: row.userId }
}

export async function assertWorker(tx: Prisma.TransactionClient, { worker, task }: { worker: WorkerIdentity; task: MediaTask }) {
  if (worker.id === 'builtin' || worker.id === '00000000-0000-4000-8000-000000000002' || worker.userId === null || worker.userId === '') denied()
  const row = await tx.registeredWorker.findFirst({ where: { ...active, id: worker.id, userId: worker.userId },
    select: { grants: true, credentialHash: true } })
  if (row?.credentialHash == null || row.credentialHash === '' || !mediaGrants(row.grants).includes(task)) denied()
}

export async function heartbeat({ worker, capacity, formats, resources }: { worker: WorkerIdentity; capacity: number; formats: string[]; resources?: ProcessingResources }) {
  if (worker.id === 'builtin' || worker.id === '00000000-0000-4000-8000-000000000002' || worker.userId === null || worker.userId === '') denied()
  const userId = worker.userId
  await workerTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM workers WHERE id = ${worker.id} FOR UPDATE`
    const row = await tx.registeredWorker.findFirst({ where: { ...active, id: worker.id, userId },
      select: { mediaHeartbeatAt: true, mediaOnlineSince: true, grants: true, credentialHash: true } })
    if (row?.credentialHash == null || row.credentialHash === '' || mediaGrants(row.grants).length === 0) denied()
    const now = new Date()
    const fresh = row.mediaHeartbeatAt !== null && now.getTime() - row.mediaHeartbeatAt.getTime() < MEDIA_HEARTBEAT_FRESH_MS
    await tx.registeredWorker.update({ where: { id: worker.id }, data: {
      lastSeenAt: now, mediaHeartbeatAt: now, mediaOnlineSince: fresh ? row.mediaOnlineSince ?? now : now,
      mediaCapacity: capacity, mediaFormats: formats,
      mediaResources: resources ?? PrismaValues.DbNull,
    } })
  })
}
