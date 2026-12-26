import { removeCheckpoint } from '@/lib/resumable-upload-checkpoints'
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
  listUploadCheckpoints,
  notifyCheckpointChange,
} from '@/lib/upload-checkpoints'

type DiscardOutcome = 'completed' | 'canceled' | 'cancel_pending'

function publishCancelPending(state: UploadState, job: UploadJob) {
  state.updateFile(job, {
    status: 'cancel_pending',
    queued: false,
    canCancel: true,
    bytesPerSecond: undefined,
  })
}

export async function markCancelPending(
  state: UploadState,
  { job, signal }: { job: UploadJob; signal: AbortSignal },
) {
  const { item } = job
  // WHY: The server durably owns cleanup; never resume this session, even if another tab discovered the outcome first.
  item.finished = true
  item.file = undefined
  item.hashController?.abort()
  if (item.session) {
    try {
      await removeCheckpoint({ owner: item.owner, sessionId: item.session.sessionId, signal })
    } catch {
      return
    }
  }
  publishCancelPending(state, job)
}

export async function cancelAttempt(state: UploadState, job: UploadJob) {
  const { batch, item } = job
  item.hashController?.abort()
  const { session } = item
  if (!session) {
    state.finish(job, 'canceled')
    return
  }
  const controller = new AbortController()
  item.controller = controller
  const request = { owner: item.owner, sessionId: session.sessionId, signal: controller.signal }
  try {
    const result = await withLock(
      { name: sessionLock(request), signal: request.signal },
      async () => {
        const status = await deleteSession(request)
        // WHY: Prevent a background fingerprint from recreating a removed checkpoint.
        item.finished = true
        await removeCheckpoint(request)
        return status
      },
    )
    if (result) state.finish(job, result)
  } catch (error) {
    if (!state.isCurrent(batch)) return
    if (isCancelPending(error)) {
      await markCancelPending(state, { job, signal: request.signal })
    } else {
      state.updateFile(job, {
        status: 'cancel_failed',
        queued: false,
        canCancel: true,
        bytesPerSecond: undefined,
      })
    }
  } finally {
    if (hasPartSize(session.partSize)) notifyCheckpointChange()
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
      !isPending(getUploadEntry(batch.progress.files, index))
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

async function discardCheckpoint(state: UploadState, request: SessionRequest) {
  const { owner, signal, sessionId } = request
  try {
    return (
      (await withLock({ name: sessionLock(request), signal, ifAvailable: true }, async () => {
        checkOwner(owner)
        if (!listUploadCheckpoints(owner).some((entry) => entry.sessionId === sessionId))
          return true
        const status = await getDiscardOutcome(request)
        const batch = state.activeBatch()
        if (batch) {
          forIdleSessionJobs({ batch, sessionId }, ({ item }) => {
            item.finished = true
            item.hashController?.abort()
            if (status === 'cancel_pending') item.file = undefined
          })
        }
        await removeCheckpoint(request)
        if (batch && state.isCurrent(batch)) {
          forIdleSessionJobs({ batch, sessionId }, (job) => {
            if (status === 'cancel_pending') publishCancelPending(state, job)
            else state.finish(job, status)
          })
        }
        return true
      })) === true
    )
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
    const discarding = saved.reduce<Promise<boolean> | undefined>((previous, { sessionId }) => {
      const discard = async (allDiscarded: boolean) =>
        (await discardCheckpoint(state, { owner, signal: controller.signal, sessionId })) &&
        allDiscarded
      return previous ? previous.then(discard) : discard(true)
    }, undefined)
    return discarding ? await discarding : true
  } finally {
    stopWatching()
    notifyCheckpointChange()
  }
}
