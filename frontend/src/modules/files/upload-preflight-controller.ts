import { getSessionId } from '@/lib/auth'
import type { UploadFilesOptions } from '@/lib/resumable-upload-queue'
import { watchUploadOwner } from '@/lib/resumable-upload-state'
import { getUploadOwner } from '@/lib/upload-checkpoints'
import { checkUploadFiles, type DuplicateRow, selectUploads } from './upload-preflight'

export type UploadPreflightReview = {
  id: number
  files: File[]
  checked: number
  rows?: DuplicateRow[]
  onCancel: () => void
  onConfirm: (included: number[]) => void
}
type PublishReview = (review: UploadPreflightReview | null) => void
type FindPendingMatch = (digest: string) => string | undefined
type ReviewJob = { owner: string; sessionId: string; id: number; files: File[]; controller: AbortController }

function isCurrent({ owner, sessionId, controller }: ReviewJob) {
  return !controller.signal.aborted && owner === getUploadOwner() && sessionId === getSessionId()
}

async function reviewFiles(job: ReviewJob, { publish, findPendingMatch }: { publish: PublishReview; findPendingMatch: FindPendingMatch }) {
  if (!isCurrent(job)) return undefined
  const { controller, files, id } = job
  const { signal } = controller
  const onCancel = () => controller.abort()
  let onAbort: (() => void) | undefined
  const canceled = new Promise<undefined>(resolve => {
    onAbort = () => {
      publish(null)
      resolve(undefined)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const onChecked = (checked: number) => publish({ id, files, checked, onCancel, onConfirm: () => undefined })
    onChecked(0)
    const result = await Promise.race([checkUploadFiles({ files, signal, onChecked, findPendingMatch }), canceled])
    if (result === undefined || !isCurrent(job)) return undefined
    if (!result.rows.length) return selectUploads(result)

    const confirmed = new Promise<number[]>(onConfirm => {
      publish({ id, files, checked: files.length, rows: result.rows, onCancel, onConfirm })
    })
    const included = await Promise.race([confirmed, canceled])
    return included === undefined ? undefined : selectUploads(result, included)
  } catch (cause) {
    if (isCurrent(job)) throw new Error('Could not check for duplicate files. Please try again.', { cause })
    return undefined
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
    if (!signal.aborted) publish(null)
  }
}

export function createUploadPreflight({ queue, publish, findPendingMatch = () => undefined }: {
  queue: (options: UploadFilesOptions) => Promise<void>
  publish: PublishReview
  findPendingMatch?: FindPendingMatch
}) {
  const jobs = new Map<number, ReviewJob>()
  let nextId = 0
  let tail = Promise.resolve()

  async function uploadFiles(options: Omit<UploadFilesOptions, 'identities'>) {
    if (!options.files.length) return
    const owner = getUploadOwner()
    const sessionId = getSessionId()
    if (owner === null || sessionId === null) throw new Error('Sign in to upload files.')

    const job = { owner, sessionId, id: nextId++, controller: new AbortController(), files: [...options.files] }
    const unwatch = watchUploadOwner(() => { if (!isCurrent(job)) job.controller.abort() })
    jobs.set(job.id, job)
    let transfer: Promise<void> | undefined
    const check = tail.then(async () => {
      const selected = await reviewFiles(job, { publish, findPendingMatch })
      if (selected && selected.files.length > 0 && isCurrent(job)) transfer = queue({ ...options, ...selected })
    })
    // WHY: Serialize review and handoff, not transfer. The next lookup can now see the prior batch in the queue.
    tail = check.then(() => undefined, () => undefined)
    try {
      await check
    } finally {
      unwatch()
      jobs.delete(job.id)
    }
    await transfer
  }

  return {
    uploadFiles,
    hasPending: () => {
      for (const job of jobs.values()) if (isCurrent(job)) return true
      return false
    },
    isReviewCurrent: (id: number) => {
      const job = jobs.get(id)
      return job !== undefined && isCurrent(job)
    },
    cancel: () => { for (const { controller } of jobs.values()) controller.abort() },
  }
}
