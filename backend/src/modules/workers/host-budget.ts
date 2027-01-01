import { randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  workerBudgetConfig,
  type WorkerBudgetConfig,
  type WorkerBudgetLimits,
  type WorkerBudgetTaskCost,
} from '../../config/worker-budget.js'

export type HostSlotOptions = { task: string; signal: AbortSignal; priority?: number }
export type HostSlotRelease = () => Promise<void>

type SlotResources = WorkerBudgetTaskCost
type SlotTotals = { cpuMillis: number; ramMb: number; gpuMemoryMb: number; heavy: number }
type SlotReservation = {
  version: number
  id: string
  task: string
  resources: SlotResources
  createdAt: number
  updatedAt: number
  expiresAt: number
  pid: number
}
type SlotSnapshot = { resources: SlotResources; expiresAt: number; mtimeMs: number }
type Heartbeat = { stop: AbortController; done: Promise<void> }

const SLOT_VERSION = 1
const SLOT_PREFIX = '.slot-'
const SLOT_SUFFIX = '.json'
const WAIT_PREFIX = '.wait-'
const AGING_MS = 60_000
const TEMP_PREFIX = '.tmp-'
const LOCK_NAME = '.lock'
const FILE_MODE = 0o640
const DIR_MODE = 0o700
const SLOT_ID_BYTES = 16
const TEMP_ID_BYTES = 8
const LOCK_RETRY_MS = 20
const LOCK_STALE_MIN_MS = 1_000
const LOCK_STALE_MAX_MS = 10_000
const HEARTBEAT_DIVISOR = 3
const MIN_HEARTBEAT_MS = 10
const HEAVY_JOB_UNITS = 1
const MAX_TASK_LENGTH = 128
const ONE_CORE_MILLIS = 1_000
const TWO_CORES_MILLIS = 2_000
const RAM_256_MB = 256
const RAM_512_MB = 512
const RAM_1_024_MB = 1_024
const RAM_2_048_MB = 2_048
const GPU_512_MB = 512
const GPU_1_024_MB = 1_024

const BUILT_IN_TASK_COSTS: ReadonlyMap<string, WorkerBudgetTaskCost> = new Map([
  ['image.thumbnail', { cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_256_MB, gpuMemoryMb: 0, heavy: false }],
  ['video.thumbnail', { cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_512_MB, gpuMemoryMb: 0, heavy: false }],
  ['image.compress', { cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_512_MB, gpuMemoryMb: 0, heavy: true }],
  // WHY: Animated WebP and GIF share the video envelope; admit them at the video tier without a GPU reservation.
  ['image.compress.animation', { cpuMillis: TWO_CORES_MILLIS, ramMb: RAM_2_048_MB, gpuMemoryMb: 0, heavy: true }],
  ['video.compress', { cpuMillis: TWO_CORES_MILLIS, ramMb: RAM_2_048_MB, gpuMemoryMb: GPU_512_MB, heavy: true }],
  ['validation.image.compress', {
    cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_512_MB, gpuMemoryMb: 0, heavy: true,
  }],
  ['validation.video.compress', {
    cpuMillis: TWO_CORES_MILLIS, ramMb: RAM_2_048_MB, gpuMemoryMb: 0, heavy: true,
  }],
  ['image.rendition', {
    cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_512_MB, gpuMemoryMb: 0, heavy: true,
  }],
  ['video.rendition', {
    cpuMillis: TWO_CORES_MILLIS, ramMb: RAM_2_048_MB, gpuMemoryMb: GPU_512_MB, heavy: true,
  }],
  ['video.frame', { cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_1_024_MB, gpuMemoryMb: 0, heavy: true }],
  ['ai.preview', { cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_1_024_MB, gpuMemoryMb: GPU_512_MB, heavy: true }],
  ['people.thumbnail', {
    cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_512_MB, gpuMemoryMb: 0, heavy: false,
  }],
  ['people.grouping', {
    cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_1_024_MB, gpuMemoryMb: 0, heavy: true,
  }],
  ['image.classification', {
    cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_1_024_MB, gpuMemoryMb: GPU_512_MB, heavy: true,
  }],
  ['image.object_detection', {
    cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_1_024_MB, gpuMemoryMb: GPU_512_MB, heavy: true,
  }],
  ['image.ocr', {
    cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_1_024_MB, gpuMemoryMb: GPU_512_MB, heavy: true,
  }],
  ['image.caption', {
    cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_1_024_MB, gpuMemoryMb: GPU_512_MB, heavy: true,
  }],
  ['image.embedding', {
    cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_1_024_MB, gpuMemoryMb: GPU_1_024_MB, heavy: true,
  }],
  ['face.analysis', {
    cpuMillis: ONE_CORE_MILLIS, ramMb: RAM_1_024_MB, gpuMemoryMb: GPU_1_024_MB, heavy: true,
  }],
])

const DEFAULT_TASK_COST: WorkerBudgetTaskCost = {
  cpuMillis: ONE_CORE_MILLIS,
  ramMb: RAM_512_MB,
  gpuMemoryMb: 0,
  heavy: true,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error &&
    (error as NodeJS.ErrnoException).code === code
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error
  }
}

async function abortableDelay({ ms, signal }: { ms: number; signal: AbortSignal }): Promise<void> {
  return await sleep(ms, undefined, { signal })
}

async function ensureDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: DIR_MODE })
  if (!(await stat(dir)).isDirectory()) throw new Error('Worker budget path is not a directory.')
}

function slotName(id: string): string {
  return `${SLOT_PREFIX}${id}${SLOT_SUFFIX}`
}

function slotPath(dir: string, id: string): string {
  return join(dir, slotName(id))
}

function temporaryName(): string {
  return `${TEMP_PREFIX}${randomBytes(TEMP_ID_BYTES).toString('hex')}`
}

async function writeJsonAtomic(options: {
  dir: string
  name: string
  data: unknown
}): Promise<void> {
  const temporary = join(options.dir, temporaryName())
  const target = join(options.dir, options.name)
  try {
    await writeFile(temporary, JSON.stringify(options.data), { flag: 'wx', mode: FILE_MODE })
    await chmod(temporary, FILE_MODE)
    await rename(temporary, target)
  } catch (error) {
    await unlinkIfPresent(temporary).catch(() => undefined)
    throw error
  }
}

function parseSlotSnapshot(raw: string): Omit<SlotSnapshot, 'mtimeMs'> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const resources = parsed.resources
  if (!isRecord(resources)) return null
  const { cpuMillis, ramMb, gpuMemoryMb, heavy } = resources
  if (!isNonNegativeFinite(cpuMillis) || !isNonNegativeFinite(ramMb) ||
    !isNonNegativeFinite(gpuMemoryMb) || typeof heavy !== 'boolean') return null
  const expiresAt = parsed.expiresAt
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null
  return { resources: { cpuMillis, ramMb, gpuMemoryMb, heavy }, expiresAt }
}

async function readSlotSnapshot(path: string): Promise<SlotSnapshot | null> {
  try {
    const info = await stat(path)
    const snapshot = parseSlotSnapshot(await readFile(path, 'utf8'))
    return snapshot === null ? null : { ...snapshot, mtimeMs: info.mtimeMs }
  } catch {
    return null
  }
}

function emptyTotals(): SlotTotals {
  return { cpuMillis: 0, ramMb: 0, gpuMemoryMb: 0, heavy: 0 }
}

function addResources(totals: SlotTotals, resources: SlotResources): void {
  totals.cpuMillis += resources.cpuMillis
  totals.ramMb += resources.ramMb
  totals.gpuMemoryMb += resources.gpuMemoryMb
  if (resources.heavy) totals.heavy += HEAVY_JOB_UNITS
}

async function cleanupTemporary(options: {
  path: string
  now: number
  staleMs: number
}): Promise<void> {
  try {
    const info = await stat(options.path)
    if (options.now - info.mtimeMs > options.staleMs) await unlinkIfPresent(options.path)
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error
  }
}

async function scanReservations(options: {
  dir: string
  staleMs: number
}): Promise<SlotTotals> {
  const now = Date.now()
  const totals = emptyTotals()
  for (const entry of await readdir(options.dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const name = entry.name
    const path = join(options.dir, name)
    if (name.startsWith(TEMP_PREFIX)) {
      await cleanupTemporary({ path, now, staleMs: options.staleMs })
      continue
    }
    if (!name.startsWith(SLOT_PREFIX) || !name.endsWith(SLOT_SUFFIX)) continue
    const snapshot = await readSlotSnapshot(path)
    if (snapshot === null || snapshot.expiresAt <= now || now - snapshot.mtimeMs > options.staleMs) {
      await unlinkIfPresent(path)
      continue
    }
    addResources(totals, snapshot.resources)
  }
  return totals
}

function lockStaleMs(staleMs: number): number {
  return Math.min(Math.max(staleMs, LOCK_STALE_MIN_MS), LOCK_STALE_MAX_MS)
}

async function removeStaleLock({ path, staleMs }: { path: string; staleMs: number }): Promise<void> {
  try {
    const info = await stat(path)
    if (Date.now() - info.mtimeMs > staleMs) await unlinkIfPresent(path)
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error
  }
}

async function createLock(path: string): Promise<void> {
  const handle = await open(path, 'wx', FILE_MODE)
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }))
    await handle.chmod(FILE_MODE)
  } catch (error) {
    await handle.close().catch(() => undefined)
    await unlinkIfPresent(path).catch(() => undefined)
    throw error
  }
  await handle.close()
}

async function acquireLock(options: {
  dir: string
  signal: AbortSignal
  staleMs: number
}): Promise<() => Promise<void>> {
  const path = join(options.dir, LOCK_NAME)
  for (;;) {
    options.signal.throwIfAborted()
    try {
      await createLock(path)
      return async () => {
        await unlinkIfPresent(path)
      }
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error
      await removeStaleLock({ path, staleMs: options.staleMs })
      await abortableDelay({ ms: LOCK_RETRY_MS, signal: options.signal })
    }
  }
}

function createReservation(options: {
  task: string
  resources: SlotResources
  staleMs: number
}): SlotReservation {
  const now = Date.now()
  return {
    version: SLOT_VERSION,
    id: randomBytes(SLOT_ID_BYTES).toString('hex'),
    task: options.task,
    resources: options.resources,
    createdAt: now,
    updatedAt: now,
    expiresAt: now + options.staleMs,
    pid: process.pid,
  }
}

function fits(options: {
  resources: SlotResources
  totals: SlotTotals
  limits: WorkerBudgetLimits
}): boolean {
  const { resources, totals, limits } = options
  if (limits.cpuMillis !== undefined && totals.cpuMillis + resources.cpuMillis > limits.cpuMillis) {
    return false
  }
  if (limits.ramMb !== undefined && totals.ramMb + resources.ramMb > limits.ramMb) return false
  if (limits.gpuMemoryMb !== undefined &&
    totals.gpuMemoryMb + resources.gpuMemoryMb > limits.gpuMemoryMb) return false
  if (resources.heavy && limits.heavyJobs !== undefined &&
    totals.heavy + HEAVY_JOB_UNITS > limits.heavyJobs) return false
  return true
}

function resourcesForTask(options: {
  task: string
  config: WorkerBudgetConfig
}): SlotResources {
  const { task, config } = options
  if (task.length === 0 || task.length > MAX_TASK_LENGTH) {
    throw new Error('Invalid worker task for host budget.')
  }
  return config.taskCosts.get(task) ?? BUILT_IN_TASK_COSTS.get(task) ?? DEFAULT_TASK_COST
}

function assertSatisfiable(options: {
  task: string
  resources: SlotResources
  limits: WorkerBudgetLimits
}): void {
  const { task, resources, limits } = options
  const impossible = (limits.cpuMillis !== undefined && resources.cpuMillis > limits.cpuMillis) ||
    (limits.ramMb !== undefined && resources.ramMb > limits.ramMb) ||
    (limits.gpuMemoryMb !== undefined && resources.gpuMemoryMb > limits.gpuMemoryMb) ||
    (resources.heavy && limits.heavyJobs !== undefined && HEAVY_JOB_UNITS > limits.heavyJobs)
  if (impossible) throw new Error(`Host budget limits cannot satisfy task ${task}.`)
}

type ReservationAttempt = {
  config: WorkerBudgetConfig
  task: string
  resources: SlotResources
  signal: AbortSignal
  waiting: SlotReservation & { priority: number }
}

type WaiterRecord = { id: string; createdAt: number; priority: number; expiresAt: number }

async function readWaiter(options: { path: string; now: number }): Promise<WaiterRecord | null> {
  const { path, now } = options
  try {
    const other = JSON.parse(await readFile(path, 'utf8')) as WaiterRecord
    if (typeof other.id !== 'string' || !Number.isFinite(other.createdAt) ||
      !Number.isFinite(other.priority) || !Number.isFinite(other.expiresAt) || other.expiresAt <= now) {
      await unlinkIfPresent(path)
      return null
    }
    return other
  } catch {
    await unlinkIfPresent(path)
    return null
  }
}

async function hasEarlierWaiter(options: { config: WorkerBudgetConfig; waiting: ReservationAttempt['waiting']; now: number }): Promise<boolean> {
    const { config, waiting, now } = options
    const order = waiting.createdAt - waiting.priority * AGING_MS
    for (const name of await readdir(config.dir)) {
      if (!name.startsWith(WAIT_PREFIX) || !name.endsWith(SLOT_SUFFIX)) continue
      const path = join(config.dir, name)
      const other = await readWaiter({ path, now })
      if (other === null) continue
      const otherOrder = other.createdAt - other.priority * AGING_MS
      if (otherOrder < order || (otherOrder === order && other.id < waiting.id)) return true
    }
    return false
}

async function reserveLocked(options: ReservationAttempt): Promise<SlotReservation | null> {
    const { config, task, resources, signal, waiting } = options
    signal.throwIfAborted()
    const totals = await scanReservations({ dir: config.dir, staleMs: config.staleMs })
    const now = Date.now()
    await writeJsonAtomic({ dir: config.dir, name: `${WAIT_PREFIX}${waiting.id}${SLOT_SUFFIX}`,
      data: { ...waiting, updatedAt: now, expiresAt: now + config.staleMs } })
    if (await hasEarlierWaiter({ config, waiting, now })) return null
    if (!fits({ resources, totals, limits: config.limits })) return null
    const reservation = createReservation({ task, resources, staleMs: config.staleMs })
    await writeJsonAtomic({ dir: config.dir, name: slotName(reservation.id), data: reservation })
    await unlinkIfPresent(join(config.dir, `${WAIT_PREFIX}${waiting.id}${SLOT_SUFFIX}`))
    if (signal.aborted) {
      await unlinkIfPresent(slotPath(config.dir, reservation.id)).catch(() => undefined)
      signal.throwIfAborted()
    }
    return reservation
}

async function tryReserve(options: ReservationAttempt): Promise<SlotReservation | null> {
  const { config, signal } = options
  await ensureDirectory(config.dir)
  const releaseLock = await acquireLock({
    dir: config.dir,
    signal,
    staleMs: lockStaleMs(config.staleMs),
  })
  try {
    return await reserveLocked(options)
  } finally {
    await releaseLock().catch(() => undefined)
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return false
    throw error
  }
}

async function refreshReservation(options: {
  config: WorkerBudgetConfig
  reservation: SlotReservation
}): Promise<boolean> {
  const { config, reservation } = options
  const name = slotName(reservation.id)
  if (!await fileExists(join(config.dir, name))) return false
  const now = Date.now()
  await writeJsonAtomic({
    dir: config.dir,
    name,
    data: { ...reservation, updatedAt: now, expiresAt: now + config.staleMs },
  })
  return true
}

async function keepReservationAlive(options: {
  config: WorkerBudgetConfig
  reservation: SlotReservation
  signal: AbortSignal
}): Promise<void> {
  const { config, reservation, signal } = options
  const intervalMs = Math.max(
    MIN_HEARTBEAT_MS,
    Math.floor(config.staleMs / HEARTBEAT_DIVISOR),
  )
  for (;;) {
    try {
      await sleep(intervalMs, undefined, { signal, ref: false })
    } catch {
      return
    }
    if (signal.aborted) return
    try {
      if (!await refreshReservation({ config, reservation })) return
    } catch {
      // WHY: Retry a transient refresh failure before the stale deadline.
      continue
    }
  }
}

function maintainReservation(options: {
  config: WorkerBudgetConfig
  reservation: SlotReservation
}): Heartbeat {
  const stop = new AbortController()
  const done = keepReservationAlive({
    config: options.config,
    reservation: options.reservation,
    signal: stop.signal,
  })
  return { stop, done }
}

async function releaseReservation(options: {
  config: WorkerBudgetConfig
  reservation: SlotReservation
  heartbeat: Heartbeat
}): Promise<void> {
  options.heartbeat.stop.abort()
  await options.heartbeat.done
  await unlinkIfPresent(slotPath(options.config.dir, options.reservation.id))
}

function createRelease(options: {
  config: WorkerBudgetConfig
  reservation: SlotReservation
  heartbeat: Heartbeat
}): HostSlotRelease {
  let pending: Promise<void> | undefined
  return () => {
    pending ??= releaseReservation(options)
    return pending
  }
}

const FRAME_PRIORITY = 3
const MAX_HOST_PRIORITY = 4
const POLL_STALE_DIVISOR = 3

function hostPriority(options: HostSlotOptions): number {
  const { task } = options
  const priority = options.priority ?? (task === 'video.frame' ? FRAME_PRIORITY : task.includes('compress') ||
    ['image.classification', 'image.object_detection', 'image.ocr', 'image.caption', 'image.embedding', 'face.analysis'].includes(task) ? 1 : 2)
  if (!Number.isInteger(priority) || priority < 0 || priority > MAX_HOST_PRIORITY) throw new Error('Invalid host budget priority.')
  return priority
}

async function waitForReservation(options: ReservationAttempt): Promise<HostSlotRelease> {
  const { config, signal } = options
  for (;;) {
    signal.throwIfAborted()
    const reservation = await tryReserve(options)
    if (reservation !== null) {
      if (signal.aborted) {
        await unlinkIfPresent(slotPath(config.dir, reservation.id)).catch(() => undefined)
        signal.throwIfAborted()
      }
      const heartbeat = maintainReservation({ config, reservation })
      return createRelease({ config, reservation, heartbeat })
    }
    await abortableDelay({ ms: Math.min(config.pollMs, Math.max(1, Math.floor(config.staleMs / POLL_STALE_DIVISOR))), signal })
  }
}

export async function acquireHostSlot(options: HostSlotOptions): Promise<HostSlotRelease> {
  const { task, signal } = options
  const config = workerBudgetConfig()
  if (config === undefined) return () => Promise.resolve()
  signal.throwIfAborted()
  const resources = resourcesForTask({ task, config })
  assertSatisfiable({ task, resources, limits: config.limits })
  const priority = hostPriority(options)
  const waiting = { ...createReservation({ task, resources, staleMs: config.staleMs }), priority }
  try {
    return await waitForReservation({ config, task, resources, signal, waiting })
  } finally {
    await unlinkIfPresent(join(config.dir, `${WAIT_PREFIX}${waiting.id}${SLOT_SUFFIX}`)).catch(() => undefined)
  }
}

export async function withHostSlot<T>(options: HostSlotOptions, work: () => Promise<T>): Promise<T> {
  const release = await acquireHostSlot(options)
  try {
    options.signal.throwIfAborted()
    return await work()
  } finally {
    await release()
  }
}
