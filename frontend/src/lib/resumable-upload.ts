import { apiFetch } from '@/lib/api'

const GOOGLE_CHUNK_SIZE = 5 * 1024 * 1024 // A multiple of Drive's 256 KiB chunk unit.

type ResumableSession = { sessionId: string; provider: 'google_drive' | 's3' }
type UploadAttempt = {
  file: File
  folderId: string | null
  targetAccountId?: string | null
  session?: ResumableSession
}
type UploadReply = { status: string; offset?: string | number }

function uploadMimeType(file: File) {
  const imageExtension = /\.(heic|heif|avif)$/i.exec(file.name)?.[1].toLowerCase()
  return file.type || (imageExtension ? `image/${imageExtension}` : 'application/octet-stream')
}

function readOffset(reply: UploadReply, fileSize: number) {
  const rawOffset = reply.offset
  const offset = typeof rawOffset === 'string' && /^\d+$/.test(rawOffset) ? Number(rawOffset) : rawOffset
  if (reply.status !== 'uploading' || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= fileSize) {
    throw new Error('Invalid upload status or offset')
  }
  return offset
}

async function uploadResumable(attempt: UploadAttempt, onProgress: (percent: number) => void) {
  const { file, folderId, targetAccountId } = attempt
  const reportOffset = (offset: number) => onProgress(Math.min(99, Math.round(offset / file.size * 100)))
  let offset = 0

  if (!attempt.session) {
    const session = await apiFetch<ResumableSession>('/uploads/resumable/init', {
      method: 'POST',
      body: JSON.stringify({
        fileName: file.name,
        mimeType: uploadMimeType(file),
        sizeBytes: String(file.size),
        folderId: folderId || undefined,
        targetAccountId: targetAccountId || undefined,
      }),
    })
    if (!session.sessionId || (session.provider !== 'google_drive' && session.provider !== 's3')) {
      throw new Error('Invalid upload session')
    }
    attempt.session = session
  } else {
    const reply = await apiFetch<UploadReply>(`/uploads/resumable/status/${attempt.session.sessionId}`)
    if (reply.status === 'completed') return
    offset = readOffset(reply, file.size)
    reportOffset(offset)
  }

  const { sessionId, provider } = attempt.session
  if (!file.size || (provider === 's3' && offset !== 0)) throw new Error('Invalid upload size or offset')

  while (true) {
    const end = provider === 's3' ? file.size : Math.min(offset + GOOGLE_CHUNK_SIZE, file.size)
    const reply = await apiFetch<UploadReply>(`/uploads/resumable/chunk/${sessionId}`, {
      method: 'PUT',
      headers: {
        'Content-Range': `bytes ${offset}-${end - 1}/${file.size}`,
        'Content-Type': 'application/octet-stream',
      },
      // File/Blob bodies can be replayed after auth refresh. The browser sets Content-Length.
      body: provider === 's3' ? file : file.slice(offset, end),
    })

    if (reply.status === 'completed') return
    if (provider === 's3') throw new Error('S3 upload did not complete')
    const nextOffset = readOffset(reply, file.size)
    if (nextOffset <= offset || nextOffset > end) throw new Error('Upload offset did not match the chunk')
    offset = nextOffset
    reportOffset(offset)
  }
}

export type UploadProgressStatus = 'uploading' | 'done' | 'error' | 'partial'
export type UploadProgressFile = { name: string; size: number; percent: number; status: Exclude<UploadProgressStatus, 'partial'> }
export type UploadProgressState = { open: boolean; fileName: string; percent: number; status: UploadProgressStatus; files: UploadProgressFile[] }

export const initialUploadProgress: UploadProgressState = { open: false, fileName: '', percent: 0, status: 'uploading', files: [] }

type Batch = { progress: UploadProgressState; failed: Map<number, UploadAttempt> }

export function createUploadActions(publish: (progress: UploadProgressState) => void, onCommitted: () => void) {
  let current: Batch | undefined

  function updateFile(batch: Batch, index: number, change: Partial<Pick<UploadProgressFile, 'status' | 'percent'>>) {
    if (current !== batch) return
    const files = [...batch.progress.files]
    files[index] = { ...files[index], ...change }
    const working = files.some(file => file.status === 'uploading')
    const done = files.filter(file => file.status === 'done').length
    const status = working ? 'uploading' : done === files.length ? 'done' : done ? 'partial' : 'error'
    const average = Math.round(files.reduce((sum, file) => sum + file.percent, 0) / files.length)
    batch.progress = { ...batch.progress, files, status, percent: status === 'done' ? 100 : Math.min(99, average) }
    publish(batch.progress)
  }

  async function runUpload(batch: Batch, index: number, attempt: UploadAttempt) {
    try {
      await uploadResumable(attempt, percent => updateFile(batch, index, { percent }))
    } catch {
      // Do not retain failed File handles for a closed or replaced batch.
      if (current === batch) batch.failed.set(index, attempt)
      updateFile(batch, index, { status: 'error' })
      return false
    }
    updateFile(batch, index, { percent: 100, status: 'done' })
    return true
  }

  async function uploadFiles(files: File[], folderId: string | null, targetAccountId?: string | null) {
    if (!files.length) return
    current?.failed.clear()
    const batch: Batch = {
      progress: {
        open: true,
        fileName: files.length === 1 ? files[0].name : `${files.length} files`,
        percent: 0,
        status: 'uploading',
        files: files.map(({ name, size }) => ({ name, size, percent: 0, status: 'uploading' })),
      },
      failed: new Map(),
    }
    current = batch
    publish(batch.progress)

    let committed = false
    for (const [index, file] of files.entries()) {
      if (await runUpload(batch, index, { file, folderId, targetAccountId })) committed = true
    }
    if (committed) onCommitted()
  }

  async function retryFailedUpload(index: number) {
    const batch = current
    const attempt = batch?.failed.get(index)
    if (!batch || !attempt) return
    // Remove while active so double clicks can't send the same session twice.
    batch.failed.delete(index)
    updateFile(batch, index, { status: 'uploading' })
    if (await runUpload(batch, index, attempt)) onCommitted()
  }

  function dismissUploadProgress() {
    if (!current) return
    const batch = current
    current = undefined
    batch.failed.clear()
    publish({ ...batch.progress, open: false })
  }

  return { uploadFiles, retryFailedUpload, dismissUploadProgress }
}
