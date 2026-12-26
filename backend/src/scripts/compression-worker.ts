import { readFile } from 'node:fs/promises'
import { CompressionWorkerClient, type CompressionTask } from '../modules/compressor/client.js'
import { runCompressionWorker } from '../modules/compressor/runner.js'

export type CompressionWorkerConfiguration = {
  apiUrl: string
  token: string
  tasks: CompressionTask[]
}

function enabled(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback
  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  throw new Error('Invalid boolean configuration.')
}

async function credential(env: NodeJS.ProcessEnv): Promise<string> {
  const direct = env.COMPRESSION_WORKER_TOKEN?.trim()
  if (direct !== undefined && direct !== '') return direct
  const file = env.COMPRESSION_WORKER_TOKEN_FILE
  if (file === undefined || file === '') throw new Error('Missing compression worker credential.')
  const token = (await readFile(file, 'utf8')).trim()
  if (!token) throw new Error('Missing compression worker credential.')
  return token
}

export async function loadConfiguration(env: NodeJS.ProcessEnv = process.env): Promise<CompressionWorkerConfiguration> {
  const tasks: CompressionTask[] = []
  if (enabled(env.COMPRESSION_IMAGE_ENABLED, true)) tasks.push('image.compress')
  if (enabled(env.COMPRESSION_VIDEO_ENABLED, false)) tasks.push('video.compress')
  if (tasks.length === 0) throw new Error('No compression task is enabled.')
  return {
    apiUrl: env.COMPRESSION_API_URL ?? 'http://backend:4000/compression-worker/v1',
    token: await credential(env),
    tasks,
  }
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = await loadConfiguration(env)
  const client = new CompressionWorkerClient(config.apiUrl, config.token)
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    await runCompressionWorker(client, { signal: controller.signal, tasks: config.tasks })
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

if (require.main === module) {
  main().catch(() => {
    console.error('Compression worker could not start. Check its configuration.')
    process.exitCode = 1
  })
}
