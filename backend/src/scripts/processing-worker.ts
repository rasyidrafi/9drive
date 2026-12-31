import { readFile } from 'node:fs/promises'
import { replicaEndpoint, runReplicaWorker } from '../modules/thumbnail-replicas/worker-client.js'
import { ProcessingWorkerClient } from '../modules/processing-worker/client.js'
import {
  isProcessingConcurrency,
  isProcessingTask,
  type ProcessingTask,
} from '../modules/processing-worker/protocol.js'
import { runProcessingWorker } from '../modules/processing-worker/runner.js'

const DEFAULT_API_URL = 'http://backend:4000/worker/v2/processing'
const DEFAULT_CONCURRENCY = 1
const STOP_GRACE_MS = 40_000
const CONCURRENCY_PATTERN = /^[1-9][0-9]*$/
const CREDENTIAL_ERROR = 'Missing processing worker credential.'
const TASKS_ERROR = 'Invalid processing tasks configuration.'
const CONCURRENCY_ERROR = 'Invalid processing concurrency configuration.'

export type ProcessingWorkerConfiguration = {
  apiUrl: string
  token: string
  tasks: ProcessingTask[]
  concurrency: number
}

function parseTasks(value: string | undefined): ProcessingTask[] {
  if (value === undefined || value.trim() === '') {
    throw new Error('No processing task is configured.')
  }
  const tasks: ProcessingTask[] = []
  for (const part of value.split(',')) {
    const entry = part.trim()
    if (entry === '' || !isProcessingTask(entry) || tasks.includes(entry)) {
      throw new Error(TASKS_ERROR)
    }
    tasks.push(entry)
  }
  return tasks
}

function parseConcurrency(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return DEFAULT_CONCURRENCY
  const normalized = value.trim()
  if (!CONCURRENCY_PATTERN.test(normalized)) throw new Error(CONCURRENCY_ERROR)
  const parsed = Number(normalized)
  if (!isProcessingConcurrency(parsed)) throw new Error(CONCURRENCY_ERROR)
  return parsed
}

async function credential(env: NodeJS.ProcessEnv): Promise<string> {
  const direct = env.WORKER_TOKEN?.trim()
  if (direct !== undefined && direct !== '') return direct
  const file = env.WORKER_TOKEN_FILE
  if (file === undefined || file === '') throw new Error(CREDENTIAL_ERROR)
  const token = (await readFile(file, 'utf8')).trim()
  if (token === '') throw new Error(CREDENTIAL_ERROR)
  return token
}

export async function loadConfiguration(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProcessingWorkerConfiguration> {
  return {
    apiUrl: env.WORKER_URL ?? DEFAULT_API_URL,
    token: await credential(env),
    tasks: parseTasks(env.WORKER_TASKS),
    concurrency: parseConcurrency(env.WORKER_CONCURRENCY),
  }
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = await loadConfiguration(env)
  const endpoint = replicaEndpoint(env.THUMBNAIL_REPLICA_URL)
  const client = new ProcessingWorkerClient(config.apiUrl, config.token)
  /* WHY: Stop claiming immediately on SIGTERM/SIGINT but let in-flight jobs
   * finish within the unit's 45s TimeoutStopSec grace instead of aborting
   * them mid-flight; a second signal aborts jobs right away. */
  const jobController = new AbortController()
  const claimController = new AbortController()
  let stopping = false
  let grace: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    if (stopping) {
      jobController.abort()
      return
    }
    stopping = true
    claimController.abort()
    grace = setTimeout(() => jobController.abort(), STOP_GRACE_MS)
    grace.unref()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const replica = runReplicaWorker({ endpoint, token: config.token, signal: claimController.signal })
  try {
    await runProcessingWorker(client, {
      signal: jobController.signal,
      claimSignal: claimController.signal,
      tasks: config.tasks,
      concurrency: config.concurrency,
    })
  } finally {
    claimController.abort()
    await replica
    jobController.abort()
    if (grace) clearTimeout(grace)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Processing worker could not start. Check its configuration.')
    process.exitCode = 1
  })
}
