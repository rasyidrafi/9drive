import { apiFetch } from '@/lib/api'
import { onSessionChange } from '@/lib/auth'
import {
  fingerprintUpload, getUploadOwner, listUploadCheckpoints, notifyCheckpointChange,
  removeUploadCheckpoint, S3_MULTIPART_THRESHOLD, saveUploadCheckpoint,
} from '@/lib/upload-checkpoints'

const GOOGLE_CHUNK_SIZE = 5 * 1024 * 1024 // A multiple of Drive's 256 KiB chunk unit.
const MAX_CONCURRENT_UPLOADS = 3
const MAX_RETRIES = 3
const MAX_CANCEL_RETRIES = 5
const CANCEL_ALL_TIMEOUT_MS = 10_000

type ResumableSession = { sessionId: string; provider: 'google_drive' | 's3'; partSize?: number }
type UploadReply = { status: string; offset?: string | number; partSize?: number }
type CancelReply = { status: 'completed' | 'canceled' }
type UploadAttempt = {
  file?: File
  folderId: string | null
  targetAccountId: string | null
  owner: string | null
  session?: ResumableSession
  fingerprint?: string
  hashTask?: Promise<void>
  hashController?: AbortController
  controller?: AbortController
  cancelRequested: boolean
  finished: boolean
  committed: boolean
  bytes: number
  sampleBytes: number
  sampleTime: number
  mode: 'upload' | 'cancel'
  resolve?: () => void
  work?: Promise<void>
}

export type UploadProgressStatus = 'uploading' | 'done' | 'error' | 'partial' | 'canceled' | 'cancel_pending'
export type UploadProgressFile = {
  preview?: File
  queued?: boolean
  name: string
  size: number
  percent: number
  status: Exclude<UploadProgressStatus, 'partial'> | 'preparing' | 'retrying' | 'finalizing' | 'canceling' | 'cancel_failed'
  canCancel?: boolean
  bytesPerSecond?: number
}
export type UploadProgressState = { open: boolean; fileName: string; percent: number; status: UploadProgressStatus; files: UploadProgressFile[] }

export const initialUploadProgress: UploadProgressState = { open: false, fileName: '', percent: 0, status: 'uploading', files: [] }

type Batch = {
  owner: string | null
  progress: UploadProgressState
  items: UploadAttempt[]
  queue: number[]
  running: Map<number, UploadAttempt>
  abandoned: boolean
  unwatch?: () => void
}

function uploadMimeType(file: File) {
  const imageExtension = /\.(heic|heif|avif)$/i.exec(file.name)?.[1].toLowerCase()
  return file.type || (imageExtension ? `image/${imageExtension}` : 'application/octet-stream')
}

function checkOwner(owner: string | null) {
  if (owner !== getUploadOwner()) throw new Error('Upload account changed')
}

function abortError() {
  return new DOMException('Upload canceled', 'AbortError')
}

function checkSignal(signal: AbortSignal) {
  if (signal.aborted) throw abortError()
}

function sessionPath(action: 'status' | 'chunk', sessionId: string) {
  return `/uploads/resumable/${action}/${encodeURIComponent(sessionId)}`
}

function readOffset(reply: UploadReply, fileSize: number, session: ResumableSession) {
  const rawOffset = reply.offset
  const offset = typeof rawOffset === 'string' && /^\d+$/.test(rawOffset) ? Number(rawOffset) : rawOffset
  if (reply.status !== 'uploading' || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= fileSize) {
    throw new Error('Invalid upload status or offset')
  }
  if (session.provider === 's3' && session.partSize &&
      (offset % session.partSize !== 0 || (reply.partSize !== undefined && reply.partSize !== session.partSize))) {
    throw new Error('Invalid S3 multipart status')
  }
  return offset
}

function isTransient(error: unknown) {
  if (!error || typeof error !== 'object') return false
  if (isCancelPending(error)) return false
  const { status, name } = error as { status?: unknown; name?: string }
  if (typeof status === 'number') return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500
  return name === 'TypeError' || name === 'NetworkError' || name === 'TimeoutError'
}

function isCancelPending(error: unknown) {
  if (!error || typeof error !== 'object') return false
  const { status, code } = error as { status?: unknown; code?: unknown }
  return status === 409 && code === 'UPLOAD_CANCEL_PENDING'
}

function waitForRetry(index: number, signal: AbortSignal, error: unknown) {
  const retryAfter = (error as { retryAfter?: string } | null)?.retryAfter
  const retryAt = retryAfter && /^\d+$/.test(retryAfter)
    ? Number(retryAfter) * 1000
    : retryAfter ? Math.max(0, Date.parse(retryAfter) - Date.now()) : 0
  const delay = Math.max(Number.isFinite(retryAt) ? retryAt : 0, Math.min(2000, 100 * 2 ** index))
  // Do not retry earlier than the server requested, or keep a slot for an
  // unbounded time. Long Retry-After values require an explicit later retry.
  if (delay > 30_000) return Promise.reject(error)
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(abortError())
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, delay)
    const cancel = () => { clearTimeout(timer); signal.removeEventListener('abort', cancel); reject(abortError()) }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

async function retryRequest<T>(
  request: () => Promise<T>, signal: AbortSignal, retries: number, onRetry: () => void,
  shouldRetry: (error: unknown) => boolean = isTransient,
) {
  for (let n = 0; ; n++) {
    checkSignal(signal)
    try { return await request() } catch (error) {
      if (signal.aborted) throw abortError()
      if (n >= retries || !shouldRetry(error)) throw error
      onRetry()
      await waitForRetry(n, signal, error)
    }
  }
}

// Use the same session lock for upload, resume and discard, including across tabs.
// A small in-process fallback also protects multiple providers when Web Locks are absent.
const localLocks = new Map<string, Promise<void>>()
async function withLock<T>(name: string, signal: AbortSignal, action: () => Promise<T>, ifAvailable = false): Promise<T | undefined> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (locks?.request) {
    if (ifAvailable) {
      return locks.request(name, { ifAvailable: true }, async lock => lock ? action() : undefined)
    }
    return locks.request(name, { signal }, async () => action())
  }
  if (ifAvailable && localLocks.has(name)) return undefined
  const previous = localLocks.get(name) ?? Promise.resolve()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const tail = previous.then(() => held)
  localLocks.set(name, tail)
  void tail.then(() => { if (localLocks.get(name) === tail) localLocks.delete(name) })
  try {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(abortError())
      const cancel = () => { signal.removeEventListener('abort', cancel); reject(abortError()) }
      signal.addEventListener('abort', cancel, { once: true })
      void previous.then(() => { signal.removeEventListener('abort', cancel); resolve() })
    })
    checkSignal(signal)
    return await action()
  } finally { release() }
}

function sessionLock(owner: string | null, sessionId: string) {
  return `9drive:upload-session:${encodeURIComponent(owner ?? '')}:${encodeURIComponent(sessionId)}`
}

function checkpointLock(owner: string | null) {
  return `9drive:upload-checkpoints:${encodeURIComponent(owner ?? '')}`
}

function pending(file: UploadProgressFile) {
  return file.queued || file.status === 'preparing' || file.status === 'uploading' || file.status === 'retrying' ||
    file.status === 'finalizing' || file.status === 'canceling'
}

export function createUploadActions(publish: (progress: UploadProgressState, owner: string | null) => void, onCommitted: () => void) {
  let current: Batch | undefined
  const discarding = new Set<string>()

  function isCurrent(batch: Batch) {
    return current === batch && !batch.abandoned && batch.owner === getUploadOwner()
  }

  function updateFile(batch: Batch, index: number, change: Partial<UploadProgressFile>) {
    if (!isCurrent(batch)) return
    const files = [...batch.progress.files]
    files[index] = { ...files[index], ...change }
    const working = files.some(pending)
    const done = files.filter(file => file.status === 'done').length
    const failed = files.some(file => file.status === 'error' || file.status === 'cancel_failed')
    const cancelPending = files.some(file => file.status === 'cancel_pending')
    const status = working ? 'uploading' : done === files.length ? 'done' : done ? 'partial' : failed ? 'error' : cancelPending ? 'cancel_pending' : 'canceled'
    const total = files.reduce((sum, file) => sum + file.size, 0)
    const bytes = batch.items.reduce((sum, item) => sum + item.bytes, 0)
    const percent = total ? Math.round(bytes / total * 100) : 0
    batch.progress = { ...batch.progress, files, status, percent: status === 'done' ? 100 : Math.min(99, percent) }
    publish(batch.progress, batch.owner)
  }

  function setBytes(batch: Batch, index: number, value: number, speed = false) {
    if (!isCurrent(batch)) return
    const item = batch.items[index]
    const size = batch.progress.files[index].size
    item.bytes = Math.max(0, Math.min(size, value))
    let bytesPerSecond: number | undefined
    const now = Date.now()
    if (speed && now > item.sampleTime && item.bytes >= item.sampleBytes) {
      bytesPerSecond = (item.bytes - item.sampleBytes) * 1000 / (now - item.sampleTime)
    }
    if (!speed || now > item.sampleTime) {
      item.sampleBytes = item.bytes
      item.sampleTime = now
    }
    updateFile(batch, index, { percent: size ? Math.min(99, Math.round(item.bytes / size * 100)) : 0, bytesPerSecond })
  }

  function sessionInUse(sessionId: string, except?: UploadAttempt) {
    return discarding.has(sessionId) || !!current?.items.some((item, index) =>
      item !== except && item.session?.sessionId === sessionId && pending(current!.progress.files[index]),
    )
  }

  function abandon(batch: Batch) {
    if (batch.abandoned) return
    batch.abandoned = true
    batch.unwatch?.()
    batch.unwatch = undefined
    for (const item of batch.items) {
      item.controller?.abort()
      item.hashController?.abort()
      item.resolve?.()
      item.resolve = undefined
      item.work = undefined
      item.file = undefined
    }
    batch.queue.length = 0
    if (current === batch) {
      current = undefined
      publish(initialUploadProgress, getUploadOwner())
    }
  }

  function watchOwner(batch: Batch) {
    if (batch.unwatch) return
    const changed = () => { if (batch.owner !== getUploadOwner()) abandon(batch) }
    const off = onSessionChange(changed)
    if (typeof window !== 'undefined') window.addEventListener('storage', changed)
    batch.unwatch = () => {
      off()
      if (typeof window !== 'undefined') window.removeEventListener('storage', changed)
    }
  }

  function stopWatchingIfIdle(batch: Batch) {
    if (batch.queue.length || batch.running.size) return
    batch.unwatch?.()
    batch.unwatch = undefined
  }

  async function editCheckpoint(owner: string | null, signal: AbortSignal, edit: () => void) {
    await withLock(checkpointLock(owner), signal, async () => { checkOwner(owner); checkSignal(signal); edit() })
  }

  function startCheckpoint(batch: Batch, item: UploadAttempt, file: File, mimeType: string) {
    const session = item.session
    if (!item.owner || !session?.partSize || item.hashTask) return
    const controller = new AbortController()
    item.hashController = controller
    const task = (async () => {
      const fingerprint = item.fingerprint ?? await fingerprintUpload(
        item.owner!, file, mimeType, item.folderId, item.targetAccountId,
        () => controller.signal.aborted || item.cancelRequested || item.finished || !isCurrent(batch), controller.signal,
      )
      if (!fingerprint || controller.signal.aborted || item.cancelRequested || item.finished || !isCurrent(batch)) return
      item.fingerprint = fingerprint
      await editCheckpoint(item.owner, controller.signal, () => {
        if (!item.cancelRequested && !item.finished && isCurrent(batch) && item.session === session) {
          saveUploadCheckpoint(item.owner!, { fingerprint, sessionId: session.sessionId, partSize: session.partSize! })
        }
      })
    })().catch(() => { /* A checkpoint is optional; the live transfer can continue. */ }).finally(() => {
      if (item.hashTask === task) item.hashTask = undefined
      if (item.hashController === controller) item.hashController = undefined
    })
    item.hashTask = task
  }

  async function removeCheckpoint(owner: string | null, sessionId: string, signal: AbortSignal) {
    try {
      await editCheckpoint(owner, signal, () => removeUploadCheckpoint(owner, sessionId))
    } catch {
      // The server outcome is authoritative even when storage or Web Locks are
      // unavailable. Still attempt local cleanup without changing accounts.
      checkOwner(owner)
      checkSignal(signal)
      removeUploadCheckpoint(owner, sessionId)
    }
  }

  function finish(batch: Batch, index: number, result: 'completed' | 'canceled') {
    const item = batch.items[index]
    item.finished = true
    item.hashController?.abort()
    item.file = undefined
    if (result === 'completed') item.bytes = batch.progress.files[index].size
    updateFile(batch, index, {
      status: result === 'completed' ? 'done' : 'canceled', percent: result === 'completed' ? 100 : batch.progress.files[index].percent,
      canCancel: false, queued: false, bytesPerSecond: undefined,
    })
    if (result === 'completed' && !item.committed && isCurrent(batch)) {
      item.committed = true
      onCommitted()
    }
  }

  async function deleteSession(owner: string | null, sessionId: string, signal: AbortSignal, onRetry: () => void) {
    return retryRequest(async () => {
      checkOwner(owner)
      const reply = await apiFetch<CancelReply>(`/uploads/resumable/${encodeURIComponent(sessionId)}`, { method: 'DELETE', signal })
      checkOwner(owner)
      if (reply?.status !== 'completed' && reply?.status !== 'canceled') throw new Error('Invalid cancellation response')
      return reply.status
    }, signal, MAX_CANCEL_RETRIES, onRetry, error => isTransient(error) && !isCancelPending(error))
  }

  async function markCancelPending(batch: Batch, index: number, item: UploadAttempt, signal: AbortSignal) {
    // The server durably owns cleanup. This session must not be resumed, even
    // if another tab discovered the pending outcome first.
    item.finished = true
    item.file = undefined
    item.hashController?.abort()
    if (item.session) {
      try { await removeCheckpoint(item.owner, item.session.sessionId, signal) } catch { return }
    }
    updateFile(batch, index, { status: 'cancel_pending', queued: false, canCancel: true, bytesPerSecond: undefined })
  }

  async function cancelAttempt(batch: Batch, index: number, item: UploadAttempt) {
    item.hashController?.abort()
    const session = item.session
    if (!session) { finish(batch, index, 'canceled'); return }
    const controller = new AbortController()
    item.controller = controller
    try {
      const result = await withLock(sessionLock(item.owner, session.sessionId), controller.signal, async () => {
        const status = await deleteSession(item.owner, session.sessionId, controller.signal, () => {})
        // Prevent a background fingerprint from recreating a removed checkpoint.
        item.finished = true
        await removeCheckpoint(item.owner, session.sessionId, controller.signal)
        return status
      })
      if (result) finish(batch, index, result)
    } catch (error) {
      if (!isCurrent(batch)) return
      if (isCancelPending(error)) {
        await markCancelPending(batch, index, item, controller.signal)
      } else {
        updateFile(batch, index, { status: 'cancel_failed', queued: false, canCancel: true, bytesPerSecond: undefined })
      }
    } finally {
      if (session.partSize) notifyCheckpointChange()
    }
  }

  async function transfer(batch: Batch, index: number, item: UploadAttempt) {
    const file = item.file!
    const signal = item.controller!.signal
    const mimeType = uploadMimeType(file)
    const assertUpload = () => { checkOwner(item.owner); checkSignal(signal) }
    const retrying = () => updateFile(batch, index, { status: 'retrying', bytesPerSecond: undefined })
    assertUpload()
    if (!file.size) throw new Error('Invalid upload size')

    if (!item.session && item.owner && file.size > S3_MULTIPART_THRESHOLD && listUploadCheckpoints(item.owner).length) {
      item.fingerprint = await fingerprintUpload(item.owner, file, mimeType, item.folderId, item.targetAccountId,
        () => signal.aborted || getUploadOwner() !== item.owner, signal)
      assertUpload()
      const checkpoint = item.fingerprint && listUploadCheckpoints(item.owner).find(saved =>
        saved.fingerprint === item.fingerprint && saved.partSize < file.size && !sessionInUse(saved.sessionId, item),
      )
      if (checkpoint) item.session = { provider: 's3', sessionId: checkpoint.sessionId, partSize: checkpoint.partSize }
    }

    const needsStatus = !!item.session
    if (!item.session) {
      // An init response must be drained even on cancellation: otherwise the
      // server may create a session whose ID we can never DELETE.
      const session = await retryRequest(() => {
        assertUpload()
        return apiFetch<ResumableSession>('/uploads/resumable/init', {
          method: 'POST', body: JSON.stringify({
            fileName: file.name, mimeType, sizeBytes: String(file.size),
            folderId: item.folderId || undefined, targetAccountId: item.targetAccountId || undefined,
          }),
        })
      }, signal, MAX_RETRIES, retrying)
      if (typeof session?.sessionId !== 'string' || !session.sessionId ||
          (session.provider !== 'google_drive' && session.provider !== 's3') ||
          (session.provider === 's3' && session.partSize !== undefined &&
            (!Number.isSafeInteger(session.partSize) || session.partSize <= 0 || session.partSize >= file.size))) {
        throw new Error('Invalid upload session')
      }
      item.session = session
      assertUpload()
      // Hash in the background rather than delaying the first PUT. A checkpoint
      // is published only after the *entire* file has been verified.
      if (session.provider === 's3' && session.partSize) startCheckpoint(batch, item, file, mimeType)
    }

    const session = item.session
    const completed = await withLock(sessionLock(item.owner, session.sessionId), signal, async () => {
      assertUpload()
      let offset = 0
      const queryStatus = async () => {
        const reply = await retryRequest(() => {
          assertUpload()
          return apiFetch<UploadReply>(sessionPath('status', session.sessionId), { signal })
        }, signal, MAX_RETRIES, retrying)
        checkOwner(item.owner)
        if (reply.status === 'completed') return true
        if (reply.status === 'failed') throw Object.assign(new Error('Upload session expired'), { status: 410 })
        assertUpload()
        offset = readOffset(reply, file.size, session)
        setBytes(batch, index, offset)
        return false
      }
      if (needsStatus && await queryStatus()) return true
      const chunkSize = session.provider === 'google_drive' ? GOOGLE_CHUNK_SIZE : session.partSize
      if (chunkSize === undefined && offset !== 0) throw new Error('Invalid upload offset')
      let failures = 0
      while (true) {
        assertUpload()
        const end = chunkSize === undefined ? file.size : Math.min(offset + chunkSize, file.size)
        const start = offset
        updateFile(batch, index, { status: 'uploading', bytesPerSecond: undefined })
        let reply: UploadReply
        try {
          reply = await apiFetch<UploadReply>(sessionPath('chunk', session.sessionId), {
            method: 'PUT', signal,
            headers: { 'Content-Range': `bytes ${start}-${end - 1}/${file.size}`, 'Content-Type': 'application/octet-stream' },
            body: chunkSize === undefined ? file : file.slice(start, end),
            onUploadProgress: loaded => {
              if (!isCurrent(batch) || signal.aborted || !Number.isFinite(loaded)) return
              const transferred = Math.max(0, Math.min(end - start, loaded))
              setBytes(batch, index, start + transferred, true)
              if (end === file.size && transferred === end - start) updateFile(batch, index, { status: 'finalizing' })
            },
          })
        } catch (error) {
          assertUpload()
          if (isCancelPending(error)) throw error
          setBytes(batch, index, start)
          retrying()
          // A lost response is ambiguous. Always consult the server before a replay.
          if (await queryStatus()) return true
          if (!isTransient(error) || failures++ >= MAX_RETRIES) throw error
          await waitForRetry(failures - 1, signal, error)
          continue
        }
        checkOwner(item.owner)
        // A successful final response wins even if cancellation was requested meanwhile.
        if (reply.status === 'completed') return true
        assertUpload()
        if (chunkSize === undefined) throw new Error('S3 upload did not complete')
        const next = readOffset(reply, file.size, session)
        if (session.provider === 's3' ? next !== end : next <= start || next > end) throw new Error('Upload offset did not match the chunk')
        offset = next
        failures = 0
        setBytes(batch, index, offset)
      }
    })
    return completed === true
  }

  async function run(batch: Batch, index: number, item: UploadAttempt) {
    try {
      if (item.mode === 'cancel') { await cancelAttempt(batch, index, item); return }
      const completed = await transfer(batch, index, item)
      if (completed) {
        item.finished = true
        item.hashController?.abort()
        if (item.session) await removeCheckpoint(item.owner, item.session.sessionId, new AbortController().signal)
        finish(batch, index, 'completed')
      } else if (item.cancelRequested && isCurrent(batch)) {
        await cancelAttempt(batch, index, item)
      }
    } catch (error) {
      if (!isCurrent(batch)) return
      if (item.session && isCancelPending(error)) {
        await markCancelPending(batch, index, item, new AbortController().signal)
        return
      }
      // A terminal server response makes the old session unusable. Only a
      // user-initiated retry should create a replacement for it.
      if (item.session && (error as { status?: number } | null)?.status === 410 && !item.cancelRequested) {
        item.hashController?.abort()
        await removeCheckpoint(item.owner, item.session.sessionId, new AbortController().signal)
        item.session = undefined
        item.bytes = 0
        updateFile(batch, index, { percent: 0 })
      }
      // If the transfer failed before background hashing finished, finish the
      // checkpoint before reporting failure so an immediate reload can resume.
      if (!item.cancelRequested && item.hashTask) await item.hashTask
      if (!isCurrent(batch)) return
      if (item.cancelRequested) await cancelAttempt(batch, index, item)
      else updateFile(batch, index, { status: 'error', queued: false, canCancel: !!item.session, bytesPerSecond: undefined })
    } finally {
      if (item.session?.partSize) notifyCheckpointChange()
    }
  }

  function pump(batch: Batch) {
    if (!isCurrent(batch)) return
    while (batch.running.size < MAX_CONCURRENT_UPLOADS && batch.queue.length) {
      const index = batch.queue.shift()!
      const item = batch.items[index]
      batch.running.set(index, item)
      item.controller = new AbortController()
      item.sampleBytes = item.bytes
      item.sampleTime = Date.now()
      updateFile(batch, index, { queued: false, status: item.mode === 'cancel' ? 'canceling' : 'preparing' })
      void run(batch, index, item).finally(() => {
        batch.running.delete(index)
        item.controller = undefined
        item.resolve?.()
        item.resolve = undefined
        item.work = undefined
        if (isCurrent(batch)) pump(batch)
        stopWatchingIfIdle(batch)
      })
    }
  }

  function enqueue(batch: Batch, index: number, mode: 'upload' | 'cancel') {
    const item = batch.items[index]
    item.mode = mode
    item.cancelRequested = mode === 'cancel'
    const promise = new Promise<void>(resolve => { item.resolve = resolve })
    item.work = promise
    batch.queue.push(index)
    watchOwner(batch)
    return promise
  }

  async function uploadFiles(files: File[], folderId: string | null, targetAccountId?: string | null) {
    if (!files.length) return
    const owner = getUploadOwner()
    if (current && current.owner !== owner) abandon(current)
    const batch: Batch = current ?? {
      owner, progress: { ...initialUploadProgress, files: [] }, items: [], queue: [], running: new Map(), abandoned: false,
    }
    current = batch
    const first = batch.items.length
    batch.items.push(...files.map(file => ({
      file, folderId: folderId || null, targetAccountId: targetAccountId || null, owner,
      cancelRequested: false, finished: false, committed: false, bytes: 0, sampleBytes: 0, sampleTime: Date.now(), mode: 'upload' as const,
    })))
    const progressFiles: UploadProgressFile[] = files.map(file => ({
      name: file.name, size: file.size, percent: 0, status: 'preparing', queued: true, canCancel: true,
      preview: /^image\/(jpeg|png|webp|gif|avif)$/i.test(file.type) ? file : undefined,
    }))
    const allFiles = [...batch.progress.files, ...progressFiles]
    batch.progress = {
      ...batch.progress, open: true, fileName: allFiles.length === 1 ? allFiles[0].name : `${allFiles.length} files`,
      files: allFiles, status: 'uploading',
    }
    const promises = files.map((_, index) => enqueue(batch, first + index, 'upload'))
    // Appending changes the byte-weighted denominator even before a transfer starts.
    updateFile(batch, first, {})
    pump(batch)
    await Promise.all(promises)
  }

  async function retryFailedUpload(index: number) {
    const batch = current
    if (!batch || !isCurrent(batch)) return
    const file = batch.progress.files[index]
    if (file?.status !== 'error' && file?.status !== 'cancel_failed') return
    if (batch.running.has(index)) {
      await batch.items[index].work
      return retryFailedUpload(index)
    }
    const mode = file.status === 'cancel_failed' ? 'cancel' : 'upload'
    const promise = enqueue(batch, index, mode)
    updateFile(batch, index, { status: mode === 'cancel' ? 'canceling' : 'preparing', queued: true, canCancel: mode === 'upload' })
    pump(batch)
    await promise
  }

  async function retryFailedUploads() {
    const batch = current
    if (!batch || !isCurrent(batch)) return
    await Promise.all(batch.progress.files.map((file, index) =>
      file.status === 'error' || file.status === 'cancel_failed' ? retryFailedUpload(index) : undefined,
    ))
  }

  async function cancelUpload(index: number) {
    const batch = current
    if (!batch || !isCurrent(batch)) return
    const file = batch.progress.files[index]
    const item = batch.items[index]
    if (!file || !item || !file.canCancel) return
    if (batch.running.has(index) && (file.status === 'error' || file.status === 'cancel_failed')) {
      await item.work
      return cancelUpload(index)
    }
    if (batch.running.has(index)) {
      item.cancelRequested = true
      item.hashController?.abort()
      item.controller?.abort()
      updateFile(batch, index, { status: 'canceling', canCancel: false, bytesPerSecond: undefined })
      return
    }
    const queuedAt = batch.queue.indexOf(index)
    if (queuedAt !== -1) {
      item.cancelRequested = true
      if (item.session) {
        item.mode = 'cancel'
        updateFile(batch, index, { status: 'canceling', canCancel: false })
      } else {
        batch.queue.splice(queuedAt, 1)
        finish(batch, index, 'canceled')
        item.resolve?.()
        item.resolve = undefined
        item.work = undefined
        stopWatchingIfIdle(batch)
      }
      return
    }
    if (!item.session) return
    const promise = enqueue(batch, index, 'cancel')
    updateFile(batch, index, { status: 'canceling', queued: true, canCancel: false })
    pump(batch)
    await promise
  }

  async function cancelAllUploads() {
    const batch = current
    if (!batch || !isCurrent(batch)) return
    // Include already-canceling work as well as the work initiated here. Logout
    // must normally wait for DELETE, but an unresponsive init cannot block it
    // forever; the owner-change guard stops all further requests after timeout.
    const inFlight = batch.items.map(item => item.work).filter((work): work is Promise<void> => !!work)
    const requests = batch.progress.files.map((file, index) => file.canCancel && file.status !== 'cancel_pending' ? cancelUpload(index) : undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all([...inFlight, ...requests]),
        new Promise<void>(resolve => { timer = setTimeout(resolve, CANCEL_ALL_TIMEOUT_MS) }),
      ])
    } finally { if (timer !== undefined) clearTimeout(timer) }
  }

  function hasPendingUploads() {
    return !!current && isCurrent(current) && current.progress.files.some(pending)
  }

  function getSavedUploadCount() {
    return listUploadCheckpoints(getUploadOwner()).filter(saved => !sessionInUse(saved.sessionId)).length
  }

  async function discardSavedUploads() {
    const owner = getUploadOwner()
    const saved = listUploadCheckpoints(owner).filter(entry => !sessionInUse(entry.sessionId))
    for (const { sessionId } of saved) discarding.add(sessionId)
    let discarded = true
    const controller = new AbortController()
    const changed = () => { if (getUploadOwner() !== owner) controller.abort() }
    const off = onSessionChange(changed)
    if (typeof window !== 'undefined') window.addEventListener('storage', changed)
    try {
      for (const { sessionId } of saved) {
        try {
          const result = await withLock(sessionLock(owner, sessionId), controller.signal, async () => {
            checkOwner(owner)
            if (!listUploadCheckpoints(owner).some(entry => entry.sessionId === sessionId)) return true
            let status: 'completed' | 'canceled' | 'cancel_pending'
            try { status = await deleteSession(owner, sessionId, controller.signal, () => {}) } catch (error) {
              if (!isCancelPending(error)) throw error
              status = 'cancel_pending'
            }
            const batch = current
            if (batch && isCurrent(batch)) {
              batch.items.forEach((item, index) => {
                if (item.session?.sessionId === sessionId && !pending(batch.progress.files[index])) {
                  item.finished = true
                  item.hashController?.abort()
                  if (status === 'cancel_pending') item.file = undefined
                }
              })
            }
            await removeCheckpoint(owner, sessionId, controller.signal)
            if (batch && isCurrent(batch)) {
              batch.items.forEach((item, index) => {
                if (item.session?.sessionId !== sessionId || pending(batch.progress.files[index])) return
                if (status === 'cancel_pending') {
                  updateFile(batch, index, { status, queued: false, canCancel: true, bytesPerSecond: undefined })
                } else finish(batch, index, status)
              })
            }
            return true
          }, true)
          if (!result) discarded = false
        } catch { discarded = false } finally { discarding.delete(sessionId) }
      }
    } finally {
      off()
      if (typeof window !== 'undefined') window.removeEventListener('storage', changed)
      notifyCheckpointChange()
    }
    return discarded
  }

  function dismissUploadProgress() {
    const batch = current
    if (!batch || !isCurrent(batch)) return
    const files = batch.progress.files.map(file => ({ ...file, preview: undefined }))
    batch.progress = { ...batch.progress, open: false, files }
    publish(batch.progress, batch.owner)
  }

  return {
    uploadFiles, retryFailedUpload, retryFailedUploads, cancelUpload, cancelAllUploads, hasPendingUploads,
    dismissUploadProgress, getSavedUploadCount, discardSavedUploads,
  }
}
