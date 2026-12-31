import { cancelAttempt, markCancelPending } from '@/lib/resumable-upload-cancellation'
import { removeCheckpoint } from '@/lib/resumable-upload-checkpoints'
import { forgetInitRequest } from '@/lib/resumable-upload-init-requests'
import type { UploadJob, UploadState } from '@/lib/resumable-upload-state'
import { transfer } from '@/lib/resumable-upload-transfer'
import {
  hasPartSize,
  HTTP_GONE,
  isCancelPending,
  type ResumableSession,
  uploadFailureCode,
} from '@/lib/resumable-upload-transport'
import { notifyCheckpointChange } from '@/lib/upload-checkpoints'

async function resetExpiredSession(
  state: UploadState,
  { job, session }: { job: UploadJob; session: ResumableSession },
) {
  // WHY: A terminal server response invalidates the session; only an explicit retry should replace it.
  const { item } = job
  await removeCheckpoint({ owner: item.owner, sessionId: session.sessionId })
  item.session = undefined
  state.setBytes(job, { value: 0 })
}

function isExpiredSession(error: unknown) {
  return (error as { status?: number } | null)?.status === HTTP_GONE || uploadFailureCode(error) === 'UPLOAD_DIGEST_MISMATCH'
}

async function handleFailedTransfer(state: UploadState, { job, error }: { job: UploadJob; error: unknown }) {
  const { item, batch } = job
  if (!state.isCurrent(batch)) return
  if (item.cancelRequested) await cancelAttempt(state, job)
  else {
    const errorCode = uploadFailureCode(error)
    state.updateFile(job, {
      status: 'error',
      queued: false,
      canCancel: !!item.session || item.initUncertain === true,
      ...(errorCode === undefined ? {} : { errorCode, canRetry: errorCode === 'DIRECT_UPLOAD_NETWORK' || errorCode === 'DIRECT_UPLOAD_PROVIDER' }),
      bytesPerSecond: undefined,
    })
  }
}

async function handleUploadFailure(
  state: UploadState,
  { job, error }: { job: UploadJob; error: unknown },
) {
  const { item, batch } = job
  if (!state.isCurrent(batch)) return
  if (isCancelPending(error)) {
    if (!item.session) item.initUncertain = true
    await markCancelPending(state, job)
    return
  }
  if (isExpiredSession(error) && !item.cancelRequested) {
    if (item.session) await resetExpiredSession(state, { job, session: item.session })
    const retired = item.requestId
    await forgetInitRequest({ owner: item.owner, requestId: retired })
    item.initUncertain = false
    item.initRetiredRequestId = retired
    item.requestId = crypto.randomUUID()
    item.initRequestFresh = true
  }
  await handleFailedTransfer(state, { job, error })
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
      if (item.session) await removeCheckpoint({ owner: item.owner, sessionId: item.session.sessionId })
      await forgetInitRequest({ owner: item.owner, requestId: item.requestId })
      state.finish(job, 'completed')
    } else if (item.cancelRequested && state.isCurrent(batch)) await cancelAttempt(state, job)
  } catch (error) {
    await handleUploadFailure(state, { job, error })
  } finally {
    if (hasPartSize(item.session?.partSize)) notifyCheckpointChange()
  }
}
