import { processingBuiltinStatus } from './processing-builtin.js'
import { mediaConfig } from '../../config/media.js'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import {
  builtinStatus as compressionBuiltinStatus,
  isCompressionTask,
  WORKER_ONLINE_MS as COMPRESSION_HEARTBEAT_FRESH_MS,
} from '../compression/auth.js'
import type { CompressionTask } from '../compression/policy.js'
import {
  builtinStatus as mediaBuiltinStatus,
  MEDIA_HEARTBEAT_FRESH_MS,
} from '../media/auth.js'
import { isMediaTask, type MediaTask } from '../media/types.js'

// WHY: The optional AI module owns its freshness window; core must not import it.
const AI_HEARTBEAT_FRESH_MS = 120_000

const registryWorkerSelect = {
  id: true,
  name: true,
  status: true,
  managedKey: true,
  grants: true,
  maxConcurrency: true,
  lastSeenAt: true,
  createdAt: true,
  processingGrants: true,
  processingTasks: true,
  processingHeartbeatAt: true,
  processingConcurrency: true,
  processingResources: true,
  processingCapabilities: true,
  compressionGrants: true,
  compressionTasks: true,
  compressionConcurrency: true,
  compressionHeartbeatAt: true,
  compressionCooldownUntil: true,
  mediaResources: true,
  compressionResources: true,
  compressionCapabilities: true,
  aiResources: true,
  mediaFormats: true,
  mediaCapacity: true,
  mediaHeartbeatAt: true,
  mediaOnlineSince: true,
  mediaCooldownUntil: true,
} satisfies Prisma.RegisteredWorkerSelect

export type RegistryWorkerRow = Prisma.RegisteredWorkerGetPayload<{
  select: typeof registryWorkerSelect
}>

export type RegistryMediaState = {
  resources: Record<string, unknown> | null
  grants: MediaTask[]
  formats: string[]
  heartbeatAt: string | null
  online: boolean
  concurrency: number
  onlineSince: string | null
  cooldownUntil: string | null
}

export type RegistryCompressionState = {
  capabilities: Record<string, unknown> | null
  resources: Record<string, unknown> | null
  grants: CompressionTask[]
  advertisedTasks: CompressionTask[]
  heartbeatAt: string | null
  online: boolean
  concurrency: number
  cooldownUntil: string | null
}

export type RegistryAiGrant = {
  task: string
  modelId: string
  modelRevision: string
}

export type RegistryAiState = {
  resources: Record<string, unknown> | null
  grants: RegistryAiGrant[]
  heartbeatAt: string | null
  online: boolean
  concurrency: number
}

export type RegistryWorker = {
  id: string
  name: string
  status: string
  managed: boolean
  createdAt: string | null
  lastSeenAt: string | null
  media: RegistryMediaState | null
  compression: RegistryCompressionState | null
  ai: RegistryAiState | null
  processing: ReturnType<typeof processingState>
}

export type RegistryBuiltins = {
  processing?: Awaited<ReturnType<typeof processingBuiltinStatus>>
  media: {
    online: boolean
    heartbeatAt: string | null
    onlineSince: string | null
    concurrency: number
    formats: string[]
  }
  compression: {
    online: boolean
    concurrency: number
    heartbeatAt: string | null
    advertisedTasks: CompressionTask[]
  }
}

export type WorkerRegistrySnapshot = {
  builtin: RegistryBuiltins
  workers: RegistryWorker[]
}

type HeartbeatOptions = {
  status: string
  heartbeat: Date | null
  now: Date
  freshnessMs: number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function hasValue(value: unknown): boolean {
  return value !== null && value !== undefined
}

function isoDate(value: unknown): string | null {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) return null
  return value.toISOString()
}

function isoDateTime(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value === '') return null
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null
}

function positiveInt(value: number, fallback: number): number {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

function nonNegativeInt(value: number, fallback: number): number {
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '' || result.includes(entry)) continue
    result.push(entry)
  }
  return result
}

function mediaGrantTasks(value: unknown): MediaTask[] {
  if (!Array.isArray(value)) return []
  const tasks: MediaTask[] = []
  for (const entry of value) {
    const record = asRecord(entry)
    if (record === null) continue
    const { task } = record
    if (!isMediaTask(task) || tasks.includes(task)) continue
    tasks.push(task)
  }
  return tasks
}

function compressionTaskList(value: unknown): CompressionTask[] {
  if (!Array.isArray(value)) return []
  const tasks: CompressionTask[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !isCompressionTask(entry) || tasks.includes(entry)) continue
    tasks.push(entry)
  }
  return tasks
}

function aiGrantList(value: unknown): RegistryAiGrant[] {
  if (!Array.isArray(value)) return []
  const grants: RegistryAiGrant[] = []
  for (const entry of value) {
    const record = asRecord(entry)
    if (record === null) continue
    const { task, modelId, modelRevision } = record
    if (typeof task !== 'string' || task === '' || isMediaTask(task)) continue
    grants.push({
      task,
      modelId: typeof modelId === 'string' ? modelId : '',
      modelRevision: typeof modelRevision === 'string' ? modelRevision : '',
    })
  }
  return grants
}

function onlineStatus({ status, heartbeat, now, freshnessMs }: HeartbeatOptions): boolean {
  if (status !== 'active' || heartbeat === null) return false
  if (!Number.isFinite(heartbeat.getTime())) return false
  return now.getTime() - heartbeat.getTime() < freshnessMs
}

function hasMediaState(row: RegistryWorkerRow, grants: readonly MediaTask[]): boolean {
  return grants.length > 0 || hasValue(row.mediaFormats) || hasValue(row.mediaHeartbeatAt) ||
    hasValue(row.mediaOnlineSince) || hasValue(row.mediaCooldownUntil)
}

function hasCompressionState(row: RegistryWorkerRow): boolean {
  return hasValue(row.compressionGrants) || hasValue(row.compressionTasks) ||
    hasValue(row.compressionHeartbeatAt) || hasValue(row.compressionCooldownUntil)
}

type MediaStateOptions = { row: RegistryWorkerRow; grants: MediaTask[]; now: Date }
function normalizeMediaState({ row, grants, now }: MediaStateOptions): RegistryMediaState {
  return {
    resources: asRecord(row.mediaResources),
    grants,
    formats: uniqueStrings(row.mediaFormats),
    heartbeatAt: isoDate(row.mediaHeartbeatAt),
    online: onlineStatus({
      status: row.status,
      heartbeat: row.mediaHeartbeatAt,
      now,
      freshnessMs: MEDIA_HEARTBEAT_FRESH_MS,
    }),
    concurrency: Math.min(
      nonNegativeInt(row.mediaCapacity, 0),
      nonNegativeInt(row.maxConcurrency, 0),
    ),
    onlineSince: isoDate(row.mediaOnlineSince),
    cooldownUntil: isoDate(row.mediaCooldownUntil),
  }
}

type CompressionStateOptions = { row: RegistryWorkerRow; now: Date }
function normalizeCompressionState({ row, now }: CompressionStateOptions): RegistryCompressionState {
  return {
    resources: asRecord(row.compressionResources),
    capabilities: asRecord(row.compressionCapabilities),
    grants: compressionTaskList(row.compressionGrants),
    advertisedTasks: compressionTaskList(row.compressionTasks),
    heartbeatAt: isoDate(row.compressionHeartbeatAt),
    online: onlineStatus({
      status: row.status,
      heartbeat: row.compressionHeartbeatAt,
      now,
      freshnessMs: COMPRESSION_HEARTBEAT_FRESH_MS,
    }),
    concurrency: positiveInt(row.compressionConcurrency, 1),
    cooldownUntil: isoDate(row.compressionCooldownUntil),
  }
}

type AiStateOptions = { row: RegistryWorkerRow; grants: RegistryAiGrant[]; now: Date }
function normalizeAiState({ row, grants, now }: AiStateOptions): RegistryAiState {
  return {
    resources: asRecord(row.aiResources),
    grants,
    heartbeatAt: isoDate(row.lastSeenAt),
    online: onlineStatus({
      status: row.status,
      heartbeat: row.lastSeenAt,
      now,
      freshnessMs: AI_HEARTBEAT_FRESH_MS,
    }),
    concurrency: positiveInt(row.maxConcurrency, 1),
  }
}

function processingState(row: RegistryWorkerRow, now: Date) {
  const grants = uniqueStrings(row.processingGrants)
  if (!grants.length) return null
  return {
    grants,
    advertisedTasks: uniqueStrings(row.processingTasks).filter(task => grants.includes(task)),
    heartbeatAt: isoDate(row.processingHeartbeatAt),
    online: onlineStatus({ status: row.status, heartbeat: row.processingHeartbeatAt, now, freshnessMs: COMPRESSION_HEARTBEAT_FRESH_MS }),
    concurrency: positiveInt(row.processingConcurrency, 1),
    resources: asRecord(row.processingResources),
    capabilities: asRecord(row.processingCapabilities),
  }
}

export function normalizeRegistryWorker(
  row: RegistryWorkerRow,
  options: { now: Date },
): RegistryWorker {
  const mediaGrants = mediaGrantTasks(row.grants)
  const media = hasMediaState(row, mediaGrants)
    ? normalizeMediaState({ row, grants: mediaGrants, now: options.now })
    : null
  const compression = hasCompressionState(row)
    ? normalizeCompressionState({ row, now: options.now })
    : null
  const aiGrants = aiGrantList(row.grants).filter(grant =>
    (media === null && compression === null) || (grant.modelId !== '' && grant.modelRevision !== ''))
  const ai = aiGrants.length > 0 || (media === null && compression === null && hasValue(row.managedKey))
    ? normalizeAiState({ row, grants: aiGrants, now: options.now })
    : null
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    managed: hasValue(row.managedKey),
    processing: processingState(row, options.now),
    createdAt: isoDate(row.createdAt),
    lastSeenAt: isoDate(row.lastSeenAt),
    media,
    compression,
    ai,
  }
}

export function registryBuiltins(): RegistryBuiltins {
  const media = mediaBuiltinStatus()
  const compression = compressionBuiltinStatus()
  return {
    media: {
      ...(media.resources && { resources: media.resources }),
      online: media.online,
      heartbeatAt: isoDateTime(media.lastSeenAt),
      onlineSince: isoDateTime(media.onlineSince),
      concurrency: nonNegativeInt(media.capacity, 0),
      formats: uniqueStrings(media.formats),
    },
    compression: {
      ...(compression.resources && { resources: compression.resources }),
      online: compression.online,
      concurrency: compression.capacity,
      heartbeatAt: isoDateTime(compression.lastSeenAt),
      advertisedTasks: compressionTaskList(compression.tasks),
    },
  }
}

export async function listWorkerRegistry(
  options: { userId: string; now?: Date },
): Promise<WorkerRegistrySnapshot> {
  const rows = await prisma.registeredWorker.findMany({
    where: { userId: options.userId },
    select: registryWorkerSelect,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  })
  const now = options.now ?? new Date()
  return {
    builtin: { ...registryBuiltins(), processing: mediaConfig.processingToken != null && mediaConfig.processingToken !== '' ? await processingBuiltinStatus() : null },
    workers: rows.map((row) => normalizeRegistryWorker(row, { now })),
  }
}
