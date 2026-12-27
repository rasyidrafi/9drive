export type WorkerBudgetLimits = {
  cpuMillis?: number
  ramMb?: number
  gpuMemoryMb?: number
  heavyJobs?: number
}

export type WorkerBudgetTaskCost = {
  cpuMillis: number
  ramMb: number
  gpuMemoryMb: number
  heavy: boolean
}

export type WorkerBudgetConfig = {
  dir: string
  limits: WorkerBudgetLimits
  staleMs: number
  pollMs: number
  taskCosts: ReadonlyMap<string, WorkerBudgetTaskCost>
}

const MILLICORES_PER_CORE = 1_000
const MAX_CPU_CORES = 1_024
const MAX_CPU_MILLIS = MAX_CPU_CORES * MILLICORES_PER_CORE
const MAX_MEMORY_MB = 1_048_576
const MAX_HEAVY_JOBS = 1_024
const DEFAULT_STALE_MS = 30_000
const MIN_STALE_MS = 50
const MAX_STALE_MS = 3_600_000
const DEFAULT_POLL_MS = 25
const MIN_POLL_MS = 1
const MAX_POLL_MS = 10_000
const MAX_DIR_LENGTH = 4_096
const MAX_TASKS_JSON_LENGTH = 8_192
const MAX_TASK_ENTRIES = 64
const MAX_TASK_NAME_LENGTH = 128
const INTEGER_PATTERN = /^\d+$/
const CPU_PATTERN = /^\d+$|^\d+\.\d{1,3}$/
const INVALID_TASKS = 'Invalid WORKER_BUDGET_TASKS configuration.'

function optionalText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function parseBoundInteger(options: {
  raw: string | undefined
  name: string
  min: number
  max: number
}): number | undefined {
  const text = optionalText(options.raw)
  if (text === undefined) return undefined
  if (!INTEGER_PATTERN.test(text)) throw new Error(`Invalid ${options.name} configuration.`)
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < options.min || value > options.max) {
    throw new Error(`Invalid ${options.name} configuration.`)
  }
  return value
}

function parseCpuMillis(raw: string | undefined): number | undefined {
  const text = optionalText(raw)
  if (text === undefined) return undefined
  if (!CPU_PATTERN.test(text)) throw new Error('Invalid WORKER_BUDGET_CPU configuration.')
  const cores = Number(text)
  if (!Number.isFinite(cores)) throw new Error('Invalid WORKER_BUDGET_CPU configuration.')
  const millis = Math.round(cores * MILLICORES_PER_CORE)
  if (millis < 1 || millis > MAX_CPU_MILLIS) throw new Error('Invalid WORKER_BUDGET_CPU configuration.')
  return millis
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isBoundedInteger(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
}

function parseTaskCost(value: unknown): WorkerBudgetTaskCost {
  if (!isRecord(value)) throw new Error(INVALID_TASKS)
  const { cpu, ramMb, gpuMb, heavy } = value
  if (typeof cpu !== 'number' || !Number.isFinite(cpu) || cpu <= 0 || cpu > MAX_CPU_CORES) {
    throw new Error(INVALID_TASKS)
  }
  if (!isBoundedInteger(ramMb, MAX_MEMORY_MB)) throw new Error(INVALID_TASKS)
  if (!isBoundedInteger(gpuMb, MAX_MEMORY_MB)) throw new Error(INVALID_TASKS)
  if (typeof heavy !== 'boolean') throw new Error(INVALID_TASKS)
  const cpuMillis = Math.round(cpu * MILLICORES_PER_CORE)
  if (cpuMillis < 1) throw new Error(INVALID_TASKS)
  return { cpuMillis, ramMb, gpuMemoryMb: gpuMb, heavy }
}

function parseTaskCosts(raw: string | undefined): ReadonlyMap<string, WorkerBudgetTaskCost> {
  const text = optionalText(raw)
  if (text === undefined) return new Map()
  if (text.length > MAX_TASKS_JSON_LENGTH) throw new Error(INVALID_TASKS)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(INVALID_TASKS)
  }
  if (!isRecord(parsed)) throw new Error(INVALID_TASKS)
  const entries = Object.entries(parsed)
  if (entries.length > MAX_TASK_ENTRIES) throw new Error(INVALID_TASKS)
  const costs = new Map<string, WorkerBudgetTaskCost>()
  for (const [task, value] of entries) {
    if (task.length === 0 || task.length > MAX_TASK_NAME_LENGTH) throw new Error(INVALID_TASKS)
    costs.set(task, parseTaskCost(value))
  }
  return costs
}

function parseLimits(env: NodeJS.ProcessEnv): WorkerBudgetLimits {
  const cpuMillis = parseCpuMillis(env.WORKER_BUDGET_CPU)
  const ramMb = parseBoundInteger({
    raw: env.WORKER_BUDGET_RAM_MB,
    name: 'WORKER_BUDGET_RAM_MB',
    min: 1,
    max: MAX_MEMORY_MB,
  })
  const gpuMemoryMb = parseBoundInteger({
    raw: env.WORKER_BUDGET_GPU_MEMORY_MB,
    name: 'WORKER_BUDGET_GPU_MEMORY_MB',
    min: 1,
    max: MAX_MEMORY_MB,
  })
  const heavyJobs = parseBoundInteger({
    raw: env.WORKER_BUDGET_HEAVY_JOBS,
    name: 'WORKER_BUDGET_HEAVY_JOBS',
    min: 1,
    max: MAX_HEAVY_JOBS,
  })
  return {
    ...(cpuMillis === undefined ? {} : { cpuMillis }),
    ...(ramMb === undefined ? {} : { ramMb }),
    ...(gpuMemoryMb === undefined ? {} : { gpuMemoryMb }),
    ...(heavyJobs === undefined ? {} : { heavyJobs }),
  }
}

export function workerBudgetConfig(env: NodeJS.ProcessEnv = process.env): WorkerBudgetConfig | undefined {
  const dir = optionalText(env.WORKER_BUDGET_DIR)
  if (dir === undefined) return undefined
  if (dir.length > MAX_DIR_LENGTH || dir.includes('\0')) {
    throw new Error('Invalid WORKER_BUDGET_DIR configuration.')
  }
  const limits = parseLimits(env)
  if (!Object.keys(limits).length) return undefined
  const staleMs = parseBoundInteger({
    raw: env.WORKER_BUDGET_STALE_MS,
    name: 'WORKER_BUDGET_STALE_MS',
    min: MIN_STALE_MS,
    max: MAX_STALE_MS,
  }) ?? DEFAULT_STALE_MS
  const pollMs = parseBoundInteger({
    raw: env.WORKER_BUDGET_POLL_MS,
    name: 'WORKER_BUDGET_POLL_MS',
    min: MIN_POLL_MS,
    max: MAX_POLL_MS,
  }) ?? DEFAULT_POLL_MS
  return {
    dir,
    limits,
    staleMs,
    pollMs,
    taskCosts: parseTaskCosts(env.WORKER_BUDGET_TASKS),
  }
}
