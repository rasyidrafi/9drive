import { prisma } from '../../config/prisma.js'
import { mergeOwnerPolicy } from './policy.js'
import {
  builtinRoutingId,
  MAX_ROUTING_WORKER_ID_LENGTH,
  type RoutingMode,
} from '../compression/routing.js'
import { parseProcessingGrants, validationError } from './processing-admin-workers.js'

const SPECIFIC_MODE = 'specific' as const
const DEFAULT_MODE: RoutingMode = 'external-only'

export type ProcessingRoutingRule = {
  mode: RoutingMode
  workerId?: string
}

export type ProcessingRoutingMap = Record<string, ProcessingRoutingRule>

type StoredRecord = Record<string, unknown>
type RoutingOptions = { record: StoredRecord; tasks: readonly string[] }
type MergeOptions = {
  stored: StoredRecord
  patch: ProcessingRoutingMap
  tasks: readonly string[]
}
type SpecificRoutingOptions = { userId: string; patch: ProcessingRoutingMap }
type LockedPolicyOptions = { userId: string; patch: ProcessingRoutingMap; tasks: readonly string[] }
function isRecord(value: unknown): value is StoredRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRoutingMode(value: unknown): value is RoutingMode {
  return value === 'external-only' || value === 'specific'
}

function parseRule(value: unknown): ProcessingRoutingRule | null {
  if (!isRecord(value)) return null
  const { mode, workerId } = value
  if (!isRoutingMode(mode)) return null
  if (mode === SPECIFIC_MODE) {
    if (
      typeof workerId !== 'string' ||
      workerId.length === 0 ||
      workerId.length > MAX_ROUTING_WORKER_ID_LENGTH ||
      workerId === builtinRoutingId || workerId === '00000000-0000-4000-8000-000000000002'
    ) {
      return null
    }
    return { mode, workerId }
  }
  return workerId === undefined ? { mode } : null
}

export function parseStoredRoutingRecord(value: unknown): StoredRecord {
  if (typeof value !== 'string' || value.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function parseProcessingRoutingRecord({
  record,
  tasks,
}: RoutingOptions): ProcessingRoutingMap {
  const entries: [string, ProcessingRoutingRule][] = []
  for (const task of tasks) {
    const raw: unknown = Object.getOwnPropertyDescriptor(record, task)?.value
    const rule = parseRule(raw)
    if (rule !== null) entries.push([task, rule])
  }
  return Object.fromEntries(entries)
}

export function resolveProcessingRouting({
  map,
  tasks,
}: {
  map: ProcessingRoutingMap
  tasks: readonly string[]
}): ProcessingRoutingMap {
  const rules = new Map(Object.entries(map))
  return Object.fromEntries(tasks.map((task) => [task, rules.get(task) ?? { mode: DEFAULT_MODE }]))
}

export function mergeProcessingRoutingRecord({
  stored,
  patch,
  tasks,
}: MergeOptions): { routing: ProcessingRoutingMap; record: StoredRecord } {
  const routing = resolveProcessingRouting({
    map: { ...parseProcessingRoutingRecord({ record: stored, tasks }), ...patch },
    tasks,
  })
  const record: StoredRecord = { ...stored, ...patch }
  return { routing, record }
}

type SpecificEntry = [string, ProcessingRoutingRule & { mode: 'specific'; workerId: string }]

function specificEntries(patch: ProcessingRoutingMap): SpecificEntry[] {
  const entries: SpecificEntry[] = []
  for (const [task, rule] of Object.entries(patch)) {
    if (rule.mode !== SPECIFIC_MODE || rule.workerId === undefined) continue
    entries.push([task, { mode: SPECIFIC_MODE, workerId: rule.workerId }])
  }
  return entries
}

export async function validateSpecificProcessingRouting({
  userId,
  patch,
}: SpecificRoutingOptions): Promise<void> {
  const specific = specificEntries(patch)
  if (specific.length === 0) return
  if (specific.some(([, rule]) => rule.workerId === builtinRoutingId || rule.workerId === '00000000-0000-4000-8000-000000000002')) validationError()
  const ids = [...new Set(specific.map(([, rule]) => rule.workerId))]
  const rows = await prisma.registeredWorker.findMany({
    where: { userId, id: { in: ids } },
    select: { id: true, status: true, managedKey: true, processingGrants: true },
  })
  const supported = new Map<string, Set<string>>()
  for (const row of rows) {
    if (row.status !== 'active' && row.status !== 'paused') continue
    if (row.managedKey != null) continue
    supported.set(row.id, new Set(parseProcessingGrants(row.processingGrants)))
  }
  for (const [task, rule] of specific) {
    if (!supported.get(rule.workerId)?.has(task)) validationError()
  }
}

export async function lockAndMergeProcessingRouting({ userId, patch, tasks }: LockedPolicyOptions) {
  return await mergeOwnerPolicy(userId, stored => mergeProcessingRoutingRecord({ stored, patch, tasks }))
}
