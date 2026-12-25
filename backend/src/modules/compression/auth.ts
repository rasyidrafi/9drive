import { resetAttempt } from './attempt.js'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { tokenHash, workerTransaction } from '../workers/runtime.js'

import { compressionTasks, type CompressionTask } from './policy.js'
export type Worker = { id: string; userId: string | null; tasks: string[] }

// A worker that misses this window is shown offline and cannot claim work.
// Leases (120s) are independent so an in-flight job can still finish after a
// temporary heartbeat delay.
export const WORKER_ONLINE_MS = 45_000

const builtinId = 'builtin'
const builtinName = 'Built-in'
const acceptedTasks = new Set<string>(compressionTasks)

function validationError(): never {
  throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request.')
}

export function denied(): never {
  throw new HttpError(401, 'COMPRESSION_AUTH', 'Compression worker authentication failed.')
}

export function isCompressionTask(value: unknown): value is CompressionTask {
  return typeof value === 'string' && acceptedTasks.has(value)
}

export function isBuiltinWorker(worker: Worker): boolean {
  return worker.id === builtinId && worker.userId === null
}

// A mixed or malformed grant array authorizes nothing.
export function parseStoredTasks(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(isCompressionTask) || new Set(value).size !== value.length) return []
  return value
}

function inputTasks(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > compressionTasks.length) validationError()
  const parsed: string[] = []
  for (const task of value) {
    if (!isCompressionTask(task) || parsed.includes(task)) validationError()
    parsed.push(task)
  }
  return parsed
}

function fresh(timestamp: Date | null | undefined, now = Date.now()): boolean {
  return timestamp !== null && timestamp !== undefined && now - timestamp.getTime() < WORKER_ONLINE_MS
}

let builtinState = {
  timestamp: 0,
  tasks: ['image.compress'] as string[],
}

export function builtinStatus() {
  const online = builtinState.timestamp > 0 && Date.now() - builtinState.timestamp < WORKER_ONLINE_MS
  return {
    online,
    tasks: [...builtinState.tasks],
    lastSeenAt: builtinState.timestamp ? new Date(builtinState.timestamp).toISOString() : null,
  }
}

function builtinToken(): string | null {
  const secret = process.env.COMPRESSION_WORKER_TOKEN
  if (!secret || secret.length < 32 || secret.length > 512) return null
  return secret
}

function tokensMatch(left: string, right: string): boolean {
  return timingSafeEqual(Buffer.from(tokenHash(left)), Buffer.from(tokenHash(right)))
}

export async function authenticate(token: string): Promise<Worker> {
  if (typeof token !== 'string' || token.length === 0 || token.length > 512) denied()

  const secret = builtinToken()
  if (secret && tokensMatch(token, secret)) {
    return { id: builtinId, userId: null, tasks: [...builtinState.tasks] }
  }

  const credentialHash = tokenHash(token)
  const row = await prisma.registeredWorker.findFirst({
    where: {
      credentialHash,
      status: 'active',
      managedKey: null,
      user: { status: 'active', role: 'admin' },
    },
    select: {
      id: true,
      userId: true,
      status: true,
      managedKey: true,
      credentialHash: true,
      compressionGrants: true,
      user: { select: { status: true, role: true } },
    },
  })
  if (!row || row.id === builtinId || !row.credentialHash || row.credentialHash !== credentialHash ||
      row.status !== 'active' || row.managedKey !== null ||
      row.user?.status !== 'active' || row.user.role !== 'admin') denied()
  const tasks = parseStoredTasks(row.compressionGrants)
  if (tasks.length === 0) denied()
  return { id: row.id, userId: row.userId, tasks }
}

export async function heartbeat(worker: Worker, tasks: string[]): Promise<void> {
  const reported = inputTasks(tasks)
  if (isBuiltinWorker(worker)) {
    builtinState = { timestamp: Date.now(), tasks: reported }
    return
  }
  if (!worker.userId || worker.id === builtinId) denied()
  const userId = worker.userId
  const workerId = worker.id

  await workerTransaction(async tx => {
    const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM workers WHERE id = ${workerId} AND user_id = ${userId} FOR UPDATE
    `
    if (!locked) denied()
    const row = await tx.registeredWorker.findFirst({
      where: {
        id: workerId,
        userId,
        status: 'active',
        managedKey: null,
        user: { status: 'active', role: 'admin' },
      },
      select: {
        id: true,
        status: true,
        managedKey: true,
        credentialHash: true,
        compressionGrants: true,
        user: { select: { status: true, role: true } },
      },
    })
    if (!row || !row.credentialHash || row.status !== 'active' || row.managedKey !== null ||
        row.user?.status !== 'active' || row.user.role !== 'admin') denied()
    const granted = parseStoredTasks(row.compressionGrants)
    if (granted.length === 0 || !reported.every(task => granted.includes(task))) denied()
    const now = new Date()
    const { count } = await tx.registeredWorker.updateMany({
      where: { id: row.id, userId, status: 'active', managedKey: null },
      data: { lastSeenAt: now, compressionHeartbeatAt: now, compressionTasks: reported },
    })
    if (count !== 1) denied()
  })
}

export async function listWorkers(userId: string): Promise<{
  id: string
  name: string
  online: boolean
  paused: boolean
  tasks: string[]
}[]> {
  const rows = await prisma.registeredWorker.findMany({
    where: { userId, managedKey: null, status: { in: ['active', 'paused'] } },
    select: {
      id: true,
      name: true,
      status: true,
      compressionGrants: true,
      compressionTasks: true,
      compressionHeartbeatAt: true,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  })
  const now = Date.now()
  const external = rows.flatMap(row => {
    const grants = parseStoredTasks(row.compressionGrants)
    if (grants.length === 0 || row.id === builtinId) return []
    const advertised = parseStoredTasks(row.compressionTasks)
    const tasks = advertised.filter(task => grants.includes(task))
    const paused = row.status === 'paused'
    return [{
      id: row.id,
      name: row.name,
      online: row.status === 'active' && fresh(row.compressionHeartbeatAt, now),
      paused,
      tasks,
    }]
  })
  const state = builtinStatus()
  return [
    { id: builtinId, name: builtinName, online: state.online, paused: false, tasks: state.tasks },
    ...external,
  ]
}

export async function register(userId: string, name: string, tasks: string[]): Promise<{ token: string }> {
  if (typeof userId !== 'string' || !userId) validationError()
  if (typeof name !== 'string') validationError()
  const normalizedName = name.trim()
  if (!normalizedName || Array.from(normalizedName).length > 80) validationError()
  const normalizedTasks = inputTasks(tasks)
  const token = randomBytes(32).toString('base64url')
  await prisma.registeredWorker.create({
    data: {
      userId,
      name: normalizedName,
      status: 'active',
      managedKey: null,
      grants: [],
      maxConcurrency: 1,
      credentialHash: tokenHash(token),
      compressionGrants: normalizedTasks,
      compressionTasks: normalizedTasks,
    },
  })
  return { token }
}

function workerNotFound(): never {
  throw new HttpError(404, 'COMPRESSION_WORKER_NOT_FOUND', 'Worker not found.')
}

function workerConflict(): never {
  throw new HttpError(409, 'COMPRESSION_WORKER_STATUS_CONFLICT', 'Worker cannot change to that status.')
}

async function releaseActive(tx: Prisma.TransactionClient, userId: string, workerId: string, action: 'pause' | 'revoke') {
  // Lock jobs before their staging rows, in the same order as completion.
  // A review already committed before the lock is never silently discarded.
  const active = await tx.$queryRaw<{ id: string; attempt: number }[]>`
    SELECT id, attempt FROM compression_jobs WHERE userId = ${userId} AND workerId = ${workerId}
      AND status IN ('leased','validating') FOR UPDATE`
  for (const job of active) {
    await tx.compressionJob.update({ where: { id: job.id }, data: {
      ...resetAttempt, status: job.attempt < 3 ? 'queued' : 'failed', availableAt: new Date(),
      errorCode: action === 'pause' ? 'WORKER_PAUSED' : 'WORKER_REVOKED',
    } })
    await tx.compressionObject.updateMany({ where: { jobId: job.id, state: 'uploading' },
      data: { state: 'discard', nextCheck: new Date() } })
  }
}

export async function manage(userId: string, id: string, action: 'pause' | 'resume' | 'revoke'): Promise<void> {
  if (action !== 'pause' && action !== 'resume' && action !== 'revoke') validationError()
  if (typeof id !== 'string' || !id || id.length > 64) workerNotFound()
  if (id === builtinId) workerNotFound()

  await workerTransaction(async tx => {
    const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM workers WHERE id = ${id} AND user_id = ${userId} FOR UPDATE
    `
    if (!locked) workerNotFound()
    const row = await tx.registeredWorker.findFirst({
      where: { id, userId, managedKey: null },
      select: { id: true, status: true, compressionGrants: true },
    })
    if (!row || parseStoredTasks(row.compressionGrants).length === 0) workerNotFound()

    if (action === 'resume') {
      if (row.status === 'revoked') workerConflict()
      if (row.status === 'paused') {
        await tx.registeredWorker.update({ where: { id: row.id }, data: { status: 'active', compressionCooldownUntil: null } })
      } else if (row.status !== 'active') workerConflict()
      return
    }
    if (action === 'pause') {
      if (row.status === 'revoked') workerConflict()
      if (row.status === 'paused') return
      if (row.status !== 'active') workerConflict()
      await tx.registeredWorker.update({
        where: { id: row.id },
        data: { status: 'paused', compressionHeartbeatAt: null },
      })
      await releaseActive(tx, userId, row.id, action)
      return
    }
    await tx.registeredWorker.update({
      where: { id: row.id },
      data: { status: 'revoked', credentialHash: null, compressionHeartbeatAt: null },
    })
    await releaseActive(tx, userId, row.id, action)
  })
}
