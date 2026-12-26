import { cancelAttempt, markCancelPending } from '@/lib/resumable-upload-cancellation'
import { removeCheckpoint } from '@/lib/resumable-upload-checkpoints'
import type { UploadJob, UploadState } from '@/lib/resumable-upload-state'
import { transfer } from '@/lib/resumable-upload-transfer'
import {
  hasPartSize,
  HTTP_GONE,
  isCancelPending,
  type ResumableSession,
} from '@/lib/resumable-upload-transport'
import { notifyCheckpointChange } from '@/lib/upload-checkpoints'

function clearSessionCheckpoint(owner: string | null, session: ResumableSession) {
  return removeCheckpoint({
    owner,
    sessionId: session.sessionId,
    signal: new AbortController().signal,
  })
}

async function resetExpiredSession(
  state: UploadState,
  { job, session }: { job: UploadJob; session: ResumableSession },
) {
  // WHY: A terminal server response invalidates the session; only an explicit retry should replace it.
  const { item } = job
  item.hashController?.abort()
  await clearSessionCheckpoint(item.owner, session)
  item.session = undefined
  item.bytes = 0
  state.updateFile(job, { percent: 0 })
}

function isExpiredSession(error: unknown) {
  return (error as { status?: number } | null)?.status === HTTP_GONE
}

async function handleFailedTransfer(state: UploadState, job: UploadJob) {
  const { item, batch } = job
  // WHY: Finish background hashing before reporting a transfer failure so an immediate reload can resume.
  if (!item.cancelRequested && item.hashTask) await item.hashTask
  if (!state.isCurrent(batch)) return
  if (item.cancelRequested) await cancelAttempt(state, job)
  else
    state.updateFile(job, {
      status: 'error',
      queued: false,
      canCancel: !!item.session,
      bytesPerSecond: undefined,
    })
}

async function handleUploadFailure(
  state: UploadState,
  { job, error }: { job: UploadJob; error: unknown },
) {
  const { item, batch } = job
  if (!state.isCurrent(batch)) return
  if (item.session && isCancelPending(error)) {
    await markCancelPending(state, { job, signal: new AbortController().signal })
    return
  }
  if (item.session && isExpiredSession(error) && !item.cancelRequested) {
    await resetExpiredSession(state, { job, session: item.session })
  }
  await handleFailedTransfer(state, job)
}

export async function runUploadJob(state: UploadState, job: UploadJob) {
  const { item, batch } = job
  try {
    if (item.mode === 'cancel') {
      await cancelAttempt(state, job)
      return
    }
    const completed = await transfer(state, job)
    if (completed) {
      item.finished = true
      item.hashController?.abort()
      if (item.session) await clearSessionCheckpoint(item.owner, item.session)
      state.finish(job, 'completed')
    } else if (item.cancelRequested && state.isCurrent(batch)) await cancelAttempt(state, job)
  } catch (error) {
    await handleUploadFailure(state, { job, error })
  } finally {
    if (hasPartSize(item.session?.partSize)) notifyCheckpointChange()
  }
}
