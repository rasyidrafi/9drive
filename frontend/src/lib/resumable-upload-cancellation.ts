import { removeCheckpoint } from '@/lib/resumable-upload-checkpoints'
import { forgetInitRequest } from '@/lib/resumable-upload-init-requests'
import {
  type Batch,
  getUploadEntry,
  isPending,
  type UploadJob,
  type UploadState,
  watchUploadOwner,
} from '@/lib/resumable-upload-state'
import {
  checkOwner,
  deleteSession,
  hasPartSize,
  isCancelPending,
  type SessionRequest,
  sessionLock,
  withLock,
} from '@/lib/resumable-upload-transport'
import {
  getUploadOwner,
  isUploadRequestId,
  listUploadCheckpoints,
  notifyCheckpointChange,
} from '@/lib/upload-checkpoints'

type DiscardOutcome = 'completed' | 'canceled' | 'cancel_pending'

function publishCancelPending(state: UploadState, job: UploadJob) {
  job.item.file = undefined
  state.updateFile(job, {
    status: 'cancel_pending',
    queued: false,
    canCancel: true,
    bytesPerSecond: undefined,
  })
}

export async function markCancelPending(state: UploadState, job: UploadJob) {
  const { owner, session } = job.item
  // WHY: The server durably owns cleanup; never resume this session, even if another tab discovered the outcome first.
  if (session) {
    try {
      await removeCheckpoint({ owner, sessionId: session.sessionId })
    } catch {
      return
    }
  }
  publishCancelPending(state, job)
  await forgetInitRequest({ owner, requestId: job.item.requestId })
}

function cancellationRequest({ item }: UploadJob) {
  if (!item.session && !item.initUncertain) return undefined
  const controller = new AbortController()
  item.controller = controller
  return { owner: item.owner, sessionId: item.session?.sessionId ?? item.requestId, signal: controller.signal, byRequest: !item.session }
}

export async function cancelAttempt(state: UploadState, job: UploadJob) {
  const { batch, item: { session } } = job
  const request = cancellationRequest(job)
  if (!request) return state.finish(job, 'canceled')
  try {
    const result = await withLock(
      { name: sessionLock(request), signal: request.signal },
      async () => {
        const status = await deleteSession(request)
        if (session) await removeCheckpoint(request)
        return status
      },
    )
    if (result) {
      await forgetInitRequest({ owner: job.item.owner, requestId: job.item.requestId })
      state.finish(job, result)
    }
  } catch (error) {
    if (!state.isCurrent(batch)) return
    if (isCancelPending(error)) {
      await markCancelPending(state, job)
    } else {
      state.updateFile(job, {
        status: 'cancel_failed',
        queued: false,
        canCancel: true,
        bytesPerSecond: undefined,
      })
    }
  } finally {
    if (hasPartSize(session?.partSize)) notifyCheckpointChange()
  }
}

function unusedCheckpoints(state: UploadState, owner: string | null) {
  return listUploadCheckpoints(owner).filter((entry) => !state.isSessionInUse(entry.sessionId))
}

export function getSavedUploadCount(state: UploadState) {
  return unusedCheckpoints(state, getUploadOwner()).length
}

function forIdleSessionJobs(
  { batch, sessionId }: { batch: Batch; sessionId: string },
  visit: (job: UploadJob) => void,
) {
  batch.items.forEach((item, index) => {
    if (
      item.session?.sessionId === sessionId &&
      !isPending(getUploadEntry(batch.files, index))
    ) {
      visit({ batch, index, item })
    }
  })
}

async function getDiscardOutcome(request: SessionRequest): Promise<DiscardOutcome> {
  try {
    return await deleteSession(request)
  } catch (error) {
    if (!isCancelPending(error)) throw error
    return 'cancel_pending'
  }
}

async function discardCheckpoint(state: UploadState, request: SessionRequest & { requestId?: string }) {
  const { owner, signal, sessionId, requestId } = request
  try {
    const discarded = (await withLock({ name: sessionLock(request), signal, ifAvailable: true }, async () => {
      checkOwner(owner)
      if (!listUploadCheckpoints(owner).some((entry) => entry.sessionId === sessionId))
        return true
      const status = await getDiscardOutcome(request)
      const batch = state.activeBatch()
      await removeCheckpoint(request)
      if (batch && state.isCurrent(batch)) {
        forIdleSessionJobs({ batch, sessionId }, (job) => {
          if (status === 'cancel_pending') publishCancelPending(state, job)
          else state.finish(job, status)
        })
      }
      return true
    })) === true
    // WHY: Legacy checkpoints have no requestId; never guess one from sessionId or a shared fingerprint.
    if (discarded && isUploadRequestId(requestId)) await forgetInitRequest({ owner, requestId })
    return discarded
  } catch {
    return false
  } finally {
    state.discarding.delete(sessionId)
  }
}

export async function discardSavedUploads(state: UploadState) {
  const owner = getUploadOwner()
  const saved = unusedCheckpoints(state, owner)
  for (const { sessionId } of saved) state.discarding.add(sessionId)
  const controller = new AbortController()
  const stopWatching = watchUploadOwner(() => {
    if (getUploadOwner() !== owner) controller.abort()
  })
  try {
    // WHY: Keep saved-upload deletion and its retries serial rather than issuing an unbounded batch of DELETEs.
    let allDiscarded = true
    for (const { sessionId, requestId } of saved) {
      if (!(await discardCheckpoint(state, { owner, signal: controller.signal, sessionId, requestId }))) allDiscarded = false
    }
    return allDiscarded
  } finally {
    stopWatching()
    notifyCheckpointChange()
  }
}
