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
  if (typeof job.url !== 'string' || !URL.canParse(job.url)) throw new Error(message)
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
const maxInterval = 15_000
const requestTimeout = 20_000
const cancelTimeout = 5_000
const requestTimedOut = 408
const serverError = 500
const rateLimited = 429
const maxFailures = 3

function transient(error: unknown) {
  if (error === null || typeof error !== 'object' || !('status' in error)) return true
  if ('code' in error && (error.code === 'DIRECT_STORAGE_UNSUPPORTED' || error.code === 'ARCHIVE_QUEUE_FULL')) return false
  return typeof error.status !== 'number' || error.status >= serverError ||
    error.status === rateLimited || error.status === requestTimedOut
}

function requestArchive(body: object, { signal: caller, timeoutMs = requestTimeout }: { signal: AbortSignal; timeoutMs?: number }) {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)])
  signal.throwIfAborted()
  return new Promise<unknown>((resolve, reject) => {
    const abort = () => reject(new DOMException('Archive request stopped', 'AbortError'))
    signal.addEventListener('abort', abort, { once: true })
    // WHY: Auth refresh is shared and may outlive this caller's deadline.
    void apiFetch<unknown>('/files/batch-download', { method: 'POST', body: JSON.stringify(body), signal })
      .then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

type PollOptions = { signal: AbortSignal; progress: DownloadOptions['progress']; interval: number }

async function retryArchiveRequest(body: object, { signal, progress, interval }: PollOptions) {
  let delay = interval
  for (let failures = 1; ; failures++) {
    try {
      return await requestArchive(body, { signal })
    } catch (error) {
      signal.throwIfAborted()
      if (!transient(error)) throw error
      if (failures >= maxFailures) throw new Error('Cannot check the archive right now. Retry with the same selection to resume.')
      progress('Cannot check the archive; retrying…')
      await wait(delay, signal)
      delay = nextDelay(delay)
    }
  }
}

type PendingArchive = { archiveId?: string }

async function prepare(options: DownloadOptions, pending: PendingArchive) {
  const { signal, fileIds, progress, pollIntervalMs = defaultInterval } = options
  const interval = Math.max(1, Math.min(pollIntervalMs, maxInterval))
  let delay = interval
  progress('Queueing archive…')
  // WHY: The server reuses an active selection even if the enqueue response was lost.
  let job = parseArchive(await retryArchiveRequest({ fileIds }, { signal, progress, interval }))
  pending.archiveId = job.archiveId
  while (job.status === 'queued' || job.status === 'running') {
    progress(job.status === 'queued' ? 'Archive queued…' : 'Preparing archive…')
    await wait(delay, signal)
    const result = await retryArchiveRequest({ archiveId: job.archiveId }, { signal, progress, interval: delay })
    const next = parseArchive(result, job.archiveId)
    delay = next.status === job.status ? nextDelay(delay) : interval
    job = next
  }
  if (job.status === 'failed') throw new Error('Archive preparation failed. Please retry.')
  return downloadUrl(job)
}

async function cancelPendingArchive(archiveId: string) {
  try {
    await requestArchive({ archiveId, cancel: true }, { signal: new AbortController().signal, timeoutMs: cancelTimeout })
    return true
  } catch {
    return false
  }
}

function nextDelay(delay: number) {
  return Math.min(maxInterval, delay * 2)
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
  const pending: PendingArchive = {}
  let url: string
  try {
    url = await prepare({ ...options, signal: AbortSignal.any([options.signal, timeout]) }, pending)
  } catch (error) {
    if (options.signal.aborted) {
      if (pending.archiveId !== undefined && await cancelPendingArchive(pending.archiveId))
        throw new DOMException('Download cancelled', 'AbortError')
      throw new Error('Stopped waiting for archive preparation. It may still finish on the server; retry the same selection to resume.')
    }
    if (timeout.aborted) throw new Error('Archive preparation may still be pending on the server. Retry the same selection to resume.')
    throw error
  }
  try {
    options.progress('Downloading archive…')
    await download(url, options)
  } catch (error) {
    if (options.signal.aborted) throw new DOMException('Download cancelled', 'AbortError')
    throw error
  }
}
