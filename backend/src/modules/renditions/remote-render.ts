import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  moveArtifacts,
  validateFrameResult,
  validateImageResult,
  validateVideoResult,
} from './remote-artifacts.js'
import type { RemoteDispatcher, RemoteTask } from './remote-types.js'
import type { Rendered } from './worker-types.js'

const PRIVATE_DIRECTORY = 0o700
const REMOTE_DIRECTORY = 'remote'

type RemoteRenderOptions = {
  dispatch: RemoteDispatcher
  userId: string
  task: RemoteTask
  sourceRef: import('../workers/processing-source.js').SourceRef
  scratch: string
  outputDir: string
  params: Record<string, unknown>
  signal: AbortSignal
  maxBytes: number
  priority?: number
  check?: () => Promise<boolean>
}

type RemoteDirectory = RemoteRenderOptions & { remote: string }

async function createRemote(options: RemoteRenderOptions): Promise<RemoteDirectory> {
  const remote = path.join(options.scratch, REMOTE_DIRECTORY)
  await mkdir(remote, { recursive: true, mode: PRIVATE_DIRECTORY })
  return { ...options, remote }
}

function isResult(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function dispatch(options: RemoteDirectory): Promise<Record<string, unknown>> {
  const result: unknown = await options.dispatch({
    userId: options.userId,
    task: options.task,
    signal: options.signal,
    sourceRef: options.sourceRef,
    outputDir: options.remote,
    params: options.params,
    ...(options.priority === undefined ? {} : { priority: options.priority }),
    ...(options.check === undefined ? {} : { check: options.check }),
  })
  if (!isResult(result)) throw new Error('invalid remote result')
  return result
}

async function cleanup(remote: string): Promise<void> {
  await rm(remote, { recursive: true, force: true }).catch(() => undefined)
}

export async function renderRemoteImage(options: RemoteRenderOptions): Promise<Rendered> {
  const context = await createRemote(options)
  try {
    const result = await dispatch(context)
    const { rendered, names } = await validateImageResult({
      directory: context.remote,
      result,
      maxBytes: options.maxBytes,
    })
    await moveArtifacts({ directory: context.remote, outputDir: options.outputDir, names })
    return rendered
  } finally {
    await cleanup(context.remote)
  }
}

export async function renderRemoteVideo(options: RemoteRenderOptions): Promise<Rendered> {
  const context = await createRemote(options)
  try {
    const result = await dispatch(context)
    if (options.params.ratePolicy !== undefined && result.ratePolicy !== options.params.ratePolicy) throw new Error('unexpected video playback policy')
    const { rendered, names } = await validateVideoResult({
      directory: context.remote,
      result,
      maxBytes: options.maxBytes,
      signal: options.signal,
    })
    await moveArtifacts({ directory: context.remote, outputDir: options.outputDir, names })
    return rendered
  } finally {
    await cleanup(context.remote)
  }
}

export async function renderRemoteFrame(
  options: RemoteRenderOptions,
): Promise<import('./remote-artifacts.js').FrameReceipts> {
  const context = await createRemote(options)
  try {
    const result = await dispatch(context)
    return await validateFrameResult(context.remote, result)
  } finally {
    await cleanup(context.remote)
  }
}
