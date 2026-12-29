import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { tokenHash } from '../workers/runtime.js'
import type { Prisma } from '@prisma/client'
import { remoteRecoveryServerConfig } from '../../config/remote-recovery-server.js'

const recoveryTasks = ['image.recovery', 'video.recovery'] as const
type RecoveryTask = typeof recoveryTasks[number]

function denied(): never {
  throw new HttpError(HTTP.UNAUTHORIZED, 'PROCESSING_AUTH', 'Processing worker authentication failed.')
}

// WHY: Fail closed unless the administrator has explicitly opted each task in.
export function configuredRecoveryTasks(value: string | undefined): RecoveryTask[] {
  if (value === undefined || value.trim() === '') return []
  const entries = value.split(',').map(entry => entry.trim())
  if (entries.some(entry => !recoveryTasks.includes(entry as RecoveryTask)) || new Set(entries).size !== entries.length) return []
  return entries as RecoveryTask[]
}

function grants(value: unknown): string[] {
  const entries: unknown[] = Array.isArray(value) ? value :
    typeof value === 'object' && value !== null && 'tasks' in value && Array.isArray(value.tasks) ? value.tasks : []
  return entries.flatMap(entry => typeof entry === 'string' ? [entry] :
    typeof entry === 'object' && entry !== null && 'task' in entry && typeof entry.task === 'string' ? [entry.task] : [])
}

export type PinnedRecoveryWorker = { workerId: string; ownerId: string; credentialHash: string; tasks: string[] }

// WHY: Keep these locks until the publication transaction commits, so revocation cannot race it.
export async function authorizeRecoveryPublication(tx: Prisma.TransactionClient, { pinned, ownerId }: { pinned: PinnedRecoveryWorker; ownerId: string }): Promise<boolean> {
  const config = remoteRecoveryServerConfig()
  if (ownerId !== pinned.ownerId || config.workerId !== pinned.workerId) return false
  const configured = configuredRecoveryTasks(config.tasks)
  if (configured.length !== pinned.tasks.length || !pinned.tasks.every(task => configured.includes(task as RecoveryTask))) return false
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${pinned.ownerId} FOR UPDATE`
  await tx.$queryRaw`SELECT id FROM workers WHERE id = ${pinned.workerId} FOR UPDATE`
  const row = await tx.registeredWorker.findFirst({
    where: { id: pinned.workerId, userId: pinned.ownerId, credentialHash: pinned.credentialHash,
      status: 'active', managedKey: null, user: { status: 'active' } },
    select: { processingGrants: true },
  })
  if (row === null) return false
  const allowed = grants(row.processingGrants)
  return pinned.tasks.every(task => allowed.includes(task === 'image.recovery' ? 'image.rendition' : 'video.rendition'))
}

export async function pinnedRecoveryWorker(): Promise<PinnedRecoveryWorker> {
  const config = remoteRecoveryServerConfig()
  const pin = config.workerId
  const configured = configuredRecoveryTasks(config.tasks)
  if (!validPin(pin) || configured.length === 0) denied()
  const row = await prisma.registeredWorker.findFirst({
    where: { id: pin, status: 'active', managedKey: null, user: { status: 'active' } },
    select: { id: true, userId: true, credentialHash: true, processingGrants: true },
  })
  if (row === null || row.userId === '' || row.credentialHash === null || row.credentialHash === '') denied()
  const allowed = grants(row.processingGrants)
  const tasks = configured.filter(task => allowed.includes(task === 'image.recovery' ? 'image.rendition' : 'video.rendition'))
  if (tasks.length !== configured.length) denied()
  return { workerId: row.id, ownerId: row.userId, credentialHash: row.credentialHash, tasks }
}

function validPin(pin: string | undefined): pin is string {
  return pin !== undefined && pin !== '' && pin !== 'builtin' && pin !== '00000000-0000-4000-8000-000000000002'
}

export async function authenticateRecoveryWorker(token: string): Promise<{ workerId: string; ownerId: string; tasks: string[] }> {
  const config = remoteRecoveryServerConfig()
  const pin = config.workerId
  const configured = configuredRecoveryTasks(config.tasks)
  if (pin === undefined || pin === '' || pin === 'builtin' || pin === '00000000-0000-4000-8000-000000000002' ||
    configured.length === 0 || !/^[\x21-\x7e]{1,512}$/.test(token)) denied()
  const row = await prisma.registeredWorker.findFirst({
    where: { id: pin, credentialHash: tokenHash(token), status: 'active', managedKey: null, user: { status: 'active' } },
    select: { id: true, userId: true, processingGrants: true },
  })
  if (row === null || row.userId === '') denied()
  const allowed = grants(row.processingGrants)
  const tasks = configured.filter(task => allowed.includes(task === 'image.recovery' ? 'image.rendition' : 'video.rendition'))
  if (tasks.length === 0) denied()
  return { workerId: row.id, ownerId: row.userId, tasks }
}
