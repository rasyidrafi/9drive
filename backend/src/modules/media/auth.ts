import { HTTP } from '../../utils/http-status.js'
import { mediaConfig } from '../../config/media.js'
import { timingSafeEqual } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { workerTransaction } from '../workers/runtime.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { leaseDigest, mediaGrants, type MediaTask, type WorkerIdentity } from './types.js'
import type { ProcessingResources } from '../workers/host-resources.js'
import { Prisma as PrismaValues } from '@prisma/client'
import { allowsExecutor } from '../workers/executor-mode.js'

const active = { status: 'active', managedKey: null, user: { status: 'active' } }
const MIN_BUILTIN_TOKEN_LENGTH = 32
const MAX_TOKEN_LENGTH = 512
export const MEDIA_HEARTBEAT_FRESH_MS = 45_000

function denied(): never {
  throw new HttpError(HTTP.UNAUTHORIZED, 'MEDIA_AUTH_INVALID', 'Media worker authentication failed.')
}

function isBuiltinCredential(credentialHash: string): boolean {
  const secret = mediaConfig.workerToken
  return secret !== undefined && secret.length >= MIN_BUILTIN_TOKEN_LENGTH &&
    timingSafeEqual(Buffer.from(credentialHash), Buffer.from(leaseDigest(secret)))
}

function isBuiltinWorker(worker: WorkerIdentity): boolean {
  return worker.id === 'builtin' && worker.userId === null
}

export async function authenticate(token: string): Promise<WorkerIdentity> {
  if (token === '' || token.length > MAX_TOKEN_LENGTH) denied()
  const credentialHash = leaseDigest(token)
  if (isBuiltinCredential(credentialHash)) {
    if (!allowsExecutor(true)) denied()
    return { id: 'builtin', userId: null }
  }
  if (!allowsExecutor(false)) denied()
  const row = await prisma.registeredWorker.findFirst({ where: { ...active, credentialHash },
    select: { id: true, userId: true, grants: true, credentialHash: true } })
  if (!row || row.credentialHash !== credentialHash || mediaGrants(row.grants).length === 0 || row.id === 'builtin') denied()
  return { id: row.id, userId: row.userId }
}

export async function assertWorker(tx: Prisma.TransactionClient, { worker, task }: { worker: WorkerIdentity; task: MediaTask }) {
  const builtinWorker = isBuiltinWorker(worker)
  if (!allowsExecutor(builtinWorker)) denied()
  if (builtinWorker) return
  if (worker.userId === null || worker.userId === '') denied()
  const row = await tx.registeredWorker.findFirst({ where: { ...active, id: worker.id, userId: worker.userId },
    select: { grants: true, credentialHash: true } })
  if (row?.credentialHash == null || row.credentialHash === '' || !mediaGrants(row.grants).includes(task)) denied()
}

let builtin = { since: 0, timestamp: 0, capacity: 0, formats: [] as string[], resources: null as ProcessingResources | null }
export function builtinStatus() {
  return {
    onlineSince: builtin.since !== 0 ? new Date(builtin.since).toISOString() : null,
    online: allowsExecutor(true) && Date.now() - builtin.timestamp < MEDIA_HEARTBEAT_FRESH_MS,
    capacity: builtin.capacity,
    formats: [...builtin.formats],
    resources: builtin.resources,
    lastSeenAt: builtin.timestamp !== 0 ? new Date(builtin.timestamp).toISOString() : null,
  }
}
export async function heartbeat({ worker, capacity, formats, resources }: { worker: WorkerIdentity; capacity: number; formats: string[]; resources?: ProcessingResources }) {
  if (worker.id === 'builtin' && worker.userId === null) {
    const now = Date.now()
    builtin = { since: now - builtin.timestamp >= MEDIA_HEARTBEAT_FRESH_MS ? now : builtin.since, timestamp: now, capacity, formats: [...formats], resources: resources ?? null }
    return
  }
  if (worker.userId === null || worker.userId === '') denied()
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
