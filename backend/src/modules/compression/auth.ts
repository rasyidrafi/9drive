import { advertisedProfiles, type CompressionProfile } from './profiles.js'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Prisma } from '@prisma/client'
import type { ProcessingResources } from '../workers/host-resources.js'
import { mediaConfig } from '../../config/media.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { tokenHash, workerTransaction } from '../workers/runtime.js'
import { type CompressionTask, compressionTasks } from './policy.js'
import { allowsExecutor } from '../workers/executor-mode.js'

export type Worker = { id: string; userId: string | null; tasks: string[] }

// WHY: Heartbeat freshness only gates claims; independent leases let jobs finish.
export const WORKER_ONLINE_MS = 45_000

export const builtinId = 'builtin'
const builtinName = 'Built-in'
const acceptedTasks = new Set<string>(compressionTasks)
const MIN_TOKEN_LENGTH = 32
const MAX_TOKEN_LENGTH = 512
const WORKER_TOKEN_BYTES = 32
const MAX_WORKER_NAME_LENGTH = 80
export const MAX_COMPRESSION_CONCURRENCY = 4

export function validationError(): never {
  throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.')
}

export function denied(): never {
  throw new HttpError(
    HTTP.UNAUTHORIZED,
    'COMPRESSION_AUTH',
    'Compression worker authentication failed.',
  )
}

export function isCompressionTask(value: unknown): value is CompressionTask {
  return typeof value === 'string' && acceptedTasks.has(value)
}

export function isBuiltinWorker(worker: Worker): boolean {
  return worker.id === builtinId && worker.userId === null
}

export function parseStoredTasks(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.every(isCompressionTask) ||
    new Set(value).size !== value.length
  )
    return []
  return value
}

function inputTasks(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > compressionTasks.length)
    validationError()
  const parsed: string[] = []
  for (const task of value) {
    if (!isCompressionTask(task) || parsed.includes(task)) validationError()
    parsed.push(task)
  }
  return parsed
}

function fresh(timestamp: Date | null | undefined, now = Date.now()): boolean {
  return (
    timestamp !== null && timestamp !== undefined && now - timestamp.getTime() < WORKER_ONLINE_MS
  )
}

export function normalizeConcurrency(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_COMPRESSION_CONCURRENCY
  )
    validationError()
  return value
}

let builtinState = {
  timestamp: 0,
  tasks: ['image.compress'] as string[],
  capacity: 1,
  capabilities: null as Prisma.InputJsonObject | null,
  resources: null as ProcessingResources | null,
}

export function builtinStatus() {
  const online =
    allowsExecutor(true) && builtinState.timestamp > 0 && Date.now() - builtinState.timestamp < WORKER_ONLINE_MS
  return {
    online,
    tasks: [...builtinState.tasks],
    capacity: builtinState.capacity,
    capabilities: builtinState.capabilities,
    resources: builtinState.resources,
    lastSeenAt: builtinState.timestamp ? new Date(builtinState.timestamp).toISOString() : null,
  }
}

function builtinToken(): string | null {
  const secret = mediaConfig.compressionToken
  if (secret == null || secret.length < MIN_TOKEN_LENGTH || secret.length > MAX_TOKEN_LENGTH)
    return null
  return secret
}

function tokensMatch(left: string, right: string): boolean {
  return timingSafeEqual(Buffer.from(tokenHash(left)), Buffer.from(tokenHash(right)))
}

export async function authenticate(token: string): Promise<Worker> {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) denied()

  const secret = builtinToken()
  if (secret !== null && tokensMatch(token, secret)) {
    if (!allowsExecutor(true)) denied()
    return { id: builtinId, userId: null, tasks: [...builtinState.tasks] }
  }

  if (!allowsExecutor(false)) denied()

  return await authenticateExternal(token)
}

async function authenticateExternal(token: string): Promise<Worker> {
  const credentialHash = tokenHash(token)
  const row = await prisma.registeredWorker.findFirst({
    where: {
      credentialHash,
      status: 'active',
      managedKey: null,
      user: { status: 'active' },
    },
    select: {
      id: true,
      userId: true,
      ...externalWorkerSelect,
    },
  })
  if (
    !hasActiveOwnerCredential(row) ||
    row.id === builtinId ||
    row.credentialHash !== credentialHash
  )
    denied()
  const tasks = parseStoredTasks(row.compressionGrants)
  if (tasks.length === 0) denied()
  return { id: row.id, userId: row.userId, tasks }
}

const externalWorkerSelect = {
  status: true,
  managedKey: true,
  credentialHash: true,
  compressionGrants: true,
  user: { select: { status: true } },
} satisfies Prisma.RegisteredWorkerSelect

type ExternalWorker = Prisma.RegisteredWorkerGetPayload<{ select: typeof externalWorkerSelect }>

function isActiveOwner(user: ExternalWorker['user'] | null | undefined): boolean {
  return user?.status === 'active'
}

function hasActiveOwnerCredential<T extends ExternalWorker>(row: T | null): row is T {
  return (
    row !== null &&
    Boolean(row.credentialHash) &&
    row.status === 'active' &&
    row.managedKey === null &&
    isActiveOwner(row.user)
  )
}

export async function lockWorker(
  tx: Prisma.TransactionClient,
  { id, userId }: { id: string; userId: string },
) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM workers WHERE id = ${id} AND user_id = ${userId} FOR UPDATE
  `
  return Boolean(rows.at(0))
}

export async function heartbeat(
  worker: Worker,
  { tasks, concurrency = 1, capabilities, resources }: { tasks: string[]; concurrency?: number; capabilities?: Record<string, unknown>; resources?: ProcessingResources },
): Promise<void> {
  if (advertisedProfiles(capabilities).length === 0) validationError()
  const reported = inputTasks(tasks)
  const capacity = normalizeConcurrency(concurrency)
  if (isBuiltinWorker(worker)) {
    builtinState = { timestamp: Date.now(), tasks: reported, capacity, capabilities: (capabilities ?? null) as Prisma.InputJsonObject | null, resources: resources ?? null }
    return
  }
  if (worker.userId == null || worker.userId === '' || worker.id === builtinId) denied()
  const userId = worker.userId
  const workerId = worker.id

  await workerTransaction(async (tx) => {
    if (!(await lockWorker(tx, { id: workerId, userId }))) denied()
    const row = await tx.registeredWorker.findFirst({
      where: {
        id: workerId,
        userId,
        status: 'active',
        managedKey: null,
        user: { status: 'active' },
      },
      select: { id: true, ...externalWorkerSelect },
    })
    if (!hasActiveOwnerCredential(row)) denied()
    const granted = parseStoredTasks(row.compressionGrants)
    if (granted.length === 0 || !reported.every((task) => granted.includes(task))) denied()
    const now = new Date()
    const { count } = await tx.registeredWorker.updateMany({
      where: { id: row.id, userId, status: 'active', managedKey: null },
      data: {
        lastSeenAt: now,
        compressionHeartbeatAt: now,
        compressionTasks: reported,
        compressionConcurrency: capacity,
        compressionCapabilities: capabilities === undefined ? Prisma.DbNull : capabilities as Prisma.InputJsonObject,
        compressionResources: resources ?? Prisma.DbNull,
      },
    })
    if (count !== 1) denied()
  })
}

type WorkerView = { profiles?: CompressionProfile[]; id: string; name: string; online: boolean; paused: boolean; tasks: string[] }

export async function listWorkers(userId: string): Promise<WorkerView[]> {
  const rows = await prisma.registeredWorker.findMany({
    where: { userId, managedKey: null, status: { in: ['active', 'paused'] } },
    select: {
      id: true,
      name: true,
      status: true,
      compressionGrants: true,
      compressionTasks: true,
      compressionHeartbeatAt: true,
      compressionCapabilities: true,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  })
  const now = Date.now()
  const external = rows.flatMap((row) => {
    const grants = parseStoredTasks(row.compressionGrants)
    if (grants.length === 0 || row.id === builtinId) return []
    const advertised = parseStoredTasks(row.compressionTasks)
    const tasks = advertised.filter((task) => grants.includes(task))
    const paused = row.status === 'paused'
    return [
      {
        id: row.id,
        name: row.name,
        online: row.status === 'active' && fresh(row.compressionHeartbeatAt, now),
        paused,
        profiles: advertisedProfiles(row.compressionCapabilities),
        tasks,
      },
    ]
  })
  const state = builtinStatus()
  return [
    { id: builtinId, name: builtinName, online: state.online, paused: false, tasks: state.tasks, ...(state.capabilities ? { profiles: advertisedProfiles(state.capabilities) } : {}) },
    ...external,
  ]
}

export async function register(
  { userId, name, tasks, concurrency = 1 }: {
    userId: string
    name: string
    tasks: string[]
    concurrency?: number
  },
): Promise<{ token: string }> {
  if (typeof userId !== 'string' || !userId) validationError()
  if (typeof name !== 'string') validationError()
  const normalizedName = name.trim()
  if (!normalizedName || Array.from(normalizedName).length > MAX_WORKER_NAME_LENGTH)
    validationError()
  const normalizedTasks = inputTasks(tasks)
  const capacity = normalizeConcurrency(concurrency)
  const token = randomBytes(WORKER_TOKEN_BYTES).toString('base64url')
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
      compressionConcurrency: capacity,
    },
  })
  return { token }
}
