import { imageFormats, renditionVideoFormats } from '../media/profile.js'
import { execute as executeRendition } from '../renditions/remote-engine.js'
import {
  ProcessingWorkerError,
  isRecord,
  normalizeTasks,
  type ProcessingTask,
} from './protocol.js'

const PREVIEW_SPECIFIER = '../ai/preview-remote-engine.js'
const PEOPLE_SPECIFIER = '../ai/people-remote-engine.js'
const UNSUPPORTED_CONFIGURATION = 'Unsupported processing task configuration.'

export type ProcessingEngineOptions = {
  task: string
  input: string
  outputDir: string
  params: Record<string, unknown>
  signal: AbortSignal
}

export type ProcessingExecute = (
  options: ProcessingEngineOptions,
) => Promise<Record<string, unknown>>

export type ProcessingEngine = {
  execute: ProcessingExecute
}

export type ProcessingEngineOverrides = Partial<
  Record<ProcessingTask, ProcessingEngine | ProcessingExecute>
>

const optionalCache = new Map<string, Promise<ProcessingEngine | null>>()

function normalizeEngine(value: unknown): ProcessingEngine | undefined {
  if (typeof value === 'function') return { execute: value as ProcessingExecute }
  if (isRecord(value) && typeof value.execute === 'function') {
    return value as unknown as ProcessingEngine
  }
  return undefined
}

async function importOptionalEngine(specifier: string): Promise<ProcessingEngine | null> {
  try {
    const loaded = (await import(specifier)) as { execute?: unknown }
    return normalizeEngine(loaded) ?? null
  } catch {
    return null
  }
}

async function loadOptionalEngine(specifier: string): Promise<ProcessingEngine | undefined> {
  let pending = optionalCache.get(specifier)
  if (pending === undefined) {
    pending = importOptionalEngine(specifier)
    optionalCache.set(specifier, pending)
  }
  return (await pending) ?? undefined
}

async function defaultEngineForTask(task: ProcessingTask): Promise<ProcessingEngine | undefined> {
  switch (task) {
    case 'image.rendition':
    case 'video.rendition':
    case 'video.frame':
      return normalizeEngine(executeRendition)
    case 'ai.preview':
      return await loadOptionalEngine(PREVIEW_SPECIFIER)
    case 'people.thumbnail':
    case 'people.grouping':
      return await loadOptionalEngine(PEOPLE_SPECIFIER)
  }
}

export async function resolveProcessingEngines({
  tasks,
  engines,
}: {
  tasks: readonly ProcessingTask[]
  engines?: ProcessingEngineOverrides
}): Promise<Map<ProcessingTask, ProcessingEngine>> {
  const normalizedTasks = normalizeTasks(tasks)
  const resolved = new Map<ProcessingTask, ProcessingEngine>()
  for (const task of normalizedTasks) {
    const override = normalizeEngine(engines?.[task])
    const engine = override ?? (await defaultEngineForTask(task))
    if (engine === undefined) throw new Error(UNSUPPORTED_CONFIGURATION)
    resolved.set(task, engine)
  }
  return resolved
}

export async function resolveEngineForTask({
  task,
  engines,
}: {
  task: ProcessingTask
  engines?: ProcessingEngineOverrides
}): Promise<ProcessingEngine> {
  const override = normalizeEngine(engines?.[task])
  const engine = override ?? (await defaultEngineForTask(task))
  if (engine === undefined) throw new ProcessingWorkerError('INVALID_JOB')
  return engine
}

const limits = {
  'image.rendition': { maxInputBytes: '67108864', inputFormats: imageFormats, outputFormats: ['webp'] },
  'video.rendition': { maxInputBytes: '1099511627776', inputFormats: renditionVideoFormats, outputFormats: ['mp4', 'hls', 'webp'] },
  'video.frame': { maxInputBytes: '1099511627776', inputFormats: [...renditionVideoFormats, 'image/gif', 'image/webp'], outputFormats: ['webp'] },
  'ai.preview': { maxInputBytes: '1099511627776', maxStillBytes: '16777216', inputFormats: [...imageFormats, ...renditionVideoFormats], outputFormats: ['webp'] },
  'people.thumbnail': { maxInputBytes: '2097152', inputFormats: ['image/webp'], outputFormats: ['webp'] },
  'people.grouping': { maxInputBytes: '67108864', outputFormats: ['json'] },
} satisfies Record<ProcessingTask, Record<string, unknown>>

export function capabilityReport({ tasks, concurrency }: {
  tasks: readonly ProcessingTask[]
  concurrency: number
}): Record<string, unknown> {
  return { tasks: tasks.map(task => ({ task, concurrency, ...limits[task] })) }
}
