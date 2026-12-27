import { randomBytes } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { tokenHash, workerTransaction } from './runtime.js'

const TOKEN_BYTES = 32
const REVOKE_ERROR_CODE = 'WORKER_REVOKED'
const BUILTIN_WORKER_ID = 'builtin'
const ACTIVE_JOB_STATUSES = ['queued', 'leased'] as const

export function validationError(): never {
  throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.')
}

export function processingWorkerNotFound(): never {
  throw new HttpError(HTTP.NOT_FOUND, 'PROCESSING_WORKER_NOT_FOUND', 'Worker not found.')
}

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function grantTasks(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (isRecord(value) && Array.isArray(value.tasks)) return value.tasks
  return []
}

function grantTask(entry: unknown): string | null {
  if (typeof entry === 'string') return entry === '' ? null : entry
  if (!isRecord(entry)) return null
  const { task } = entry
  return typeof task === 'string' && task !== '' ? task : null
}

export function parseProcessingGrants(value: unknown): string[] {
  const result: string[] = []
  for (const entry of grantTasks(value)) {
    const task = grantTask(entry)
    if (task !== null && !result.includes(task)) result.push(task)
  }
  return result
}

type RegistrationOptions = { userId: string; name: string; tasks: string[] }

export async function registerProcessingWorker({
  userId,
  name,
  tasks,
}: RegistrationOptions): Promise<{ token: string }> {
  const token = randomBytes(TOKEN_BYTES).toString('base64url')
  await prisma.registeredWorker.create({
    data: {
      userId,
      name,
      status: 'active',
      managedKey: null,
      grants: [],
      credentialHash: tokenHash(token),
      processingGrants: [...tasks],
    },
  })
  return { token }
}

type CancelOptions = { userId: string; workerId: string }

async function cancelActiveJobs(
  tx: Prisma.TransactionClient,
  { userId, workerId }: CancelOptions,
): Promise<void> {
  const data = {
    status: 'cancelled',
    completedAt: new Date(),
    errorCode: REVOKE_ERROR_CODE,
    leaseHash: null,
    leaseExpiresAt: null,
  }
  const status = { in: [...ACTIVE_JOB_STATUSES] }
  await tx.processingJob.updateMany({
    where: { userId, workerId, status },
    data,
  })
  await tx.processingJob.updateMany({
    where: { userId, targetWorkerId: workerId, status },
    data,
  })
}

type RevokeOptions = { userId: string; id: string }

export async function revokeProcessingWorker({ userId, id }: RevokeOptions): Promise<void> {
  if (id === BUILTIN_WORKER_ID) processingWorkerNotFound()
  await workerTransaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM workers WHERE id = ${id} AND user_id = ${userId} FOR UPDATE
    `
    if (rows.length === 0) processingWorkerNotFound()
    const worker = await tx.registeredWorker.findFirst({
      where: { id, userId, managedKey: null },
      select: { id: true, status: true, processingGrants: true },
    })
    if (worker === null || parseProcessingGrants(worker.processingGrants).length === 0) {
      processingWorkerNotFound()
    }
    await tx.registeredWorker.update({
      where: { id: worker.id },
      data: {
        status: 'revoked',
        credentialHash: null,
        processingHeartbeatAt: null,
      },
    })
    await cancelActiveJobs(tx, { userId, workerId: worker.id })
  })
}
