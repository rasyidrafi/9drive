import { readFile } from 'node:fs/promises'
import { cpus, freemem, hostname, totalmem } from 'node:os'

export type ProcessingResources = {
  cpuPercent?: number
  memoryBytes?: number
  memoryLimitBytes?: number
  gpuMemoryBytes?: number
  activeJobs?: number
  hostId?: string
}

const CGROUP_MEMORY_MAX = '/sys/fs/cgroup/memory.max'
const CGROUP_MEMORY_CURRENT = '/sys/fs/cgroup/memory.current'
const CGROUP_V1_LIMIT = '/sys/fs/cgroup/memory/memory.limit_in_bytes'
const CGROUP_V1_USAGE = '/sys/fs/cgroup/memory/memory.usage_in_bytes'
const FULL_PERCENT = 100
const MAX_HOST_ID_LENGTH = 128
const ZERO = 0

export type ProcessingResourceReporter = (options: {
  activeJobs: number
}) => Promise<ProcessingResources> | ProcessingResources

type CpuSnapshot = {
  idle: number
  total: number
}

type MemoryUsage = {
  used?: number
  limit?: number
}

async function readOptionalText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8')
  } catch {
    return undefined
  }
}

function parseByteCount(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (!/^[0-9]+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= ZERO ? parsed : undefined
}

async function readCgroupMemory(
  limitPath: string,
  usagePath: string,
): Promise<MemoryUsage> {
  const [limitText, usageText] = await Promise.all([
    readOptionalText(limitPath),
    readOptionalText(usagePath),
  ])
  return {
    limit: parseByteCount(limitText),
    used: parseByteCount(usageText),
  }
}

async function readMemory(): Promise<{ used: number; limit: number }> {
  const hostLimit = totalmem()
  const hostUsed = Math.max(ZERO, hostLimit - freemem())
  const versionTwo = await readCgroupMemory(CGROUP_MEMORY_MAX, CGROUP_MEMORY_CURRENT)
  let legacy: MemoryUsage = {}
  if (versionTwo.limit === undefined && versionTwo.used === undefined) {
    legacy = await readCgroupMemory(CGROUP_V1_LIMIT, CGROUP_V1_USAGE)
  }
  const limit = Math.min(versionTwo.limit ?? legacy.limit ?? hostLimit, hostLimit)
  const used = versionTwo.used ?? legacy.used ?? hostUsed
  return {
    used: Math.max(ZERO, Math.round(used)),
    limit: Math.max(ZERO, Math.round(limit)),
  }
}

function cpuSnapshot(): CpuSnapshot {
  let idle = 0
  let total = 0
  for (const processor of cpus()) {
    const { user, nice, sys, idle: processorIdle, irq } = processor.times
    idle += processorIdle
    total += user + nice + sys + processorIdle + irq
  }
  return { idle, total }
}

function cpuPercent(previous: CpuSnapshot, current: CpuSnapshot): number {
  const totalDelta = current.total - previous.total
  if (totalDelta <= ZERO) return ZERO
  const idleDelta = current.idle - previous.idle
  const used = 1 - idleDelta / totalDelta
  const clamped = Math.min(1, Math.max(ZERO, used))
  return Math.round(clamped * FULL_PERCENT)
}

function activeJobCount(value: number): number | undefined {
  if (!Number.isSafeInteger(value) || value < ZERO) return undefined
  return value
}

export function createHostResourceReporter(): ProcessingResourceReporter {
  let previous = cpuSnapshot()
  return async ({ activeJobs }) => {
    const current = cpuSnapshot()
    const cpu = cpuPercent(previous, current)
    previous = current
    const memory = await readMemory()
    const host = hostname().slice(0, MAX_HOST_ID_LENGTH)
    const active = activeJobCount(activeJobs)
    const resources: ProcessingResources = {
      cpuPercent: cpu,
      memoryBytes: memory.used,
      memoryLimitBytes: memory.limit,
    }
    if (active !== undefined) resources.activeJobs = active
    if (host !== '') resources.hostId = host
    return resources
  }
}
