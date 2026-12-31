import { imageFormats, renditionVideoFormats } from '../modules/media/profile.js'
import { readFile } from 'node:fs/promises'
import { CompressionWorkerClient, isCompressionConcurrency, type CompressionTask } from '../modules/compressor/client.js'
import { videoProfiles } from '../modules/compressor/video-profiles.js'
import { requireVideoEncoders, videoOutput } from '../modules/compressor/normalize-video.js'
import { bestEffort } from '../modules/compressor/normalize.js'
import { runCompressionWorker } from '../modules/compressor/runner.js'
import { maxImageInputBytes, maxVideoBytes } from '../modules/compression/policy.js'

const VIDEO_TASK = 'video.compress'

export type CompressionWorkerConfiguration = {
  apiUrl: string
  token: string
  tasks: CompressionTask[]
  concurrency?: number
}

function enabled(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback
  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  throw new Error('Invalid boolean configuration.')
}

function parseConcurrency(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const normalized = value.trim()
  if (!/^[1-9][0-9]*$/.test(normalized)) throw new Error('Invalid compression concurrency configuration.')
  const concurrency = Number(normalized)
  if (!isCompressionConcurrency(concurrency)) throw new Error('Invalid compression concurrency configuration.')
  return concurrency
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
  if (enabled(env.COMPRESSION_VIDEO_ENABLED, false)) tasks.push(VIDEO_TASK)
  if (tasks.length === 0) throw new Error('No compression task is enabled.')
  const concurrency = parseConcurrency(env.COMPRESSION_CONCURRENCY)
  return {
    apiUrl: env.COMPRESSION_API_URL ?? 'http://backend:4000/worker/v2/compression',
    token: await credential(env),
    tasks,
    ...(concurrency === undefined ? {} : { concurrency }),
  }
}

export async function compressionEngines(config: Pick<CompressionWorkerConfiguration, 'tasks'>, env: NodeJS.ProcessEnv) {
  const { profiles, settings } = videoProfiles(env)
  const videoEnabled = config.tasks.includes(VIDEO_TASK)
  if (videoEnabled) for (const encoder of new Set(settings.map(item => item.encoder))) await requireVideoEncoders(encoder)
  const videos = new Map(settings.map((item, index) => [profiles.at(index)?.id ?? 'default', bestEffort('video', item)]))
  const engines = { image: bestEffort('image'), video: videos.get('default'), videos }
  const capabilities = {
    ...(videoEnabled ? { profiles } : {}),
    contentProbe: true,
    mimeTypes: [
      'application/octet-stream',
      ...(config.tasks.includes('image.compress') ? [...imageFormats, 'image/tiff', 'image/bmp', 'image/x-icon', 'image/jp2'] : []),
      ...(config.tasks.includes(VIDEO_TASK) ? renditionVideoFormats : []),
    ],
    maxInputBytes: { 'image.compress': maxImageInputBytes.toString(), [VIDEO_TASK]: maxVideoBytes.toString() },
    encoders: videoEnabled ? [...new Set(settings.flatMap(({ encoder }) => [encoder, videoOutput(encoder).audio]))] : [],
    outputFormats: [
      ...(config.tasks.includes('image.compress') ? ['image/webp', 'image/avif'] : []),
      ...(videoEnabled ? [...new Set(settings.map(({ encoder }) => videoOutput(encoder).mime))] : []),
    ],
  }
  return { engines, capabilities }
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = await loadConfiguration(env)
  const { engines, capabilities } = await compressionEngines(config, env)
  const client = new CompressionWorkerClient(config.apiUrl, config.token)
  const STOP_GRACE_MS = 40_000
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
  try {
    await runCompressionWorker(client, {
      signal: jobController.signal, claimSignal: claimController.signal, tasks: config.tasks, engines, capabilities,
      ...(config.concurrency === undefined ? {} : { concurrency: config.concurrency }),
    })
  } finally {
    claimController.abort()
    jobController.abort()
    if (grace) clearTimeout(grace)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Compression worker could not start. Check its configuration.')
    process.exitCode = 1
  })
}
