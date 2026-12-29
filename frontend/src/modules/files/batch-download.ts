import { apiFetch } from '@/lib/api'

type SavePicker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>
type Archive = { archiveId: string; status: 'queued' | 'running' | 'ready' | 'failed'; url?: string }

export function openBatchDestination() {
  const picker = (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker
  return picker?.call(window, { suggestedName: '9drive-download.zip' })
}

function isArchive(value: unknown): value is Archive {
  return value !== null && typeof value === 'object' && 'archiveId' in value &&
    typeof value.archiveId === 'string' && value.archiveId !== '' && 'status' in value &&
    typeof value.status === 'string' && ['queued', 'running', 'ready', 'failed'].includes(value.status)
}

function parseArchive(value: unknown, expectedId?: string): Archive {
  if (!isArchive(value) || (expectedId !== undefined && value.archiveId !== expectedId)) throw new Error('Invalid archive job response.')
  return value
}

function downloadUrl(job: Archive) {
  const message = 'Invalid archive download URL.'
  if (job.url === undefined || !URL.canParse(job.url)) throw new Error(message)
  const url = new URL(job.url)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error(message)
  return url.href
}

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException('Download cancelled', 'AbortError')); return }
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
    function abort() { clearTimeout(timer); reject(new DOMException('Download cancelled', 'AbortError')) }
    signal.addEventListener('abort', abort, { once: true })
  })
}

type DownloadOptions = {
  fileIds: string[]
  destination: FileSystemFileHandle | undefined
  progress: (message: string) => void
  signal: AbortSignal
  pollIntervalMs?: number
  timeoutMs?: number
}

const defaultTimeout = 600_000
const defaultInterval = 2_000
const serverError = 500
const rateLimited = 429
const maxFailures = 3

function transient(error: unknown) {
  if (error === null || typeof error !== 'object' || !('status' in error)) return true
  if ('code' in error && error.code === 'DIRECT_STORAGE_UNSUPPORTED') return false
  return typeof error.status !== 'number' || error.status >= serverError || error.status === rateLimited
}

async function prepare({ signal, fileIds, progress, pollIntervalMs = defaultInterval }: DownloadOptions) {
  const request = (body: object) => apiFetch<unknown>('/files/batch-download', {
    method: 'POST', body: JSON.stringify(body), signal,
  })
  progress('Queueing archive…')
  let job = parseArchive(await request({ fileIds }))
  let failures = 0
  while (job.status === 'queued' || job.status === 'running') {
    progress(job.status === 'queued' ? 'Archive queued…' : 'Preparing archive…')
    await wait(pollIntervalMs, signal)
    let result: unknown
    try {
      result = await request({ archiveId: job.archiveId })
      failures = 0
    } catch (error) {
      if (!transient(error)) throw error
      if (++failures >= maxFailures) throw new Error('Archive worker unavailable. Please retry.')
      progress('Archive worker unavailable; retrying…')
      continue
    }
    job = parseArchive(result, job.archiveId)
  }
  if (job.status === 'failed') throw new Error('Archive preparation failed. Please retry.')
  return downloadUrl(job)
}

async function download(url: string, { destination, signal }: DownloadOptions) {
  signal.throwIfAborted()
  if (!destination) {
    const link = document.createElement('a')
    link.href = url
    link.rel = 'noreferrer'
    link.download = '9drive-download.zip'
    link.click()
    return
  }
  const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal })
  if (!response.ok || !response.body) throw new Error('Could not download archive. Please retry.')
  await response.body.pipeTo(await destination.createWritable(), { signal })
}

export async function saveBatchZip(options: DownloadOptions) {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? defaultTimeout)
  const context = { ...options, signal: AbortSignal.any([options.signal, timeout]) }
  try {
    const url = await prepare(context)
    options.progress('Downloading archive…')
    await download(url, context)
  } catch (error) {
    if (options.signal.aborted) throw new DOMException('Download cancelled', 'AbortError')
    if (timeout.aborted) throw new Error('Archive download timed out. Please retry.')
    throw error
  }
}
