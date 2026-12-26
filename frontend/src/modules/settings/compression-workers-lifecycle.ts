import { useState } from 'react'
import { apiFetch } from '@/lib/api'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import {
  BUILTIN_COMPRESSION_WORKER_ID,
  type CompressionWorker,
  type CompressionWorkerAction,
} from './compression'
import type { useCompressionOverview } from './compression-settings-overview'
import { useToast } from '@/components/ui/toast'

type WorkerOverview = Pick<
  ReturnType<typeof useCompressionOverview>,
  'setData' | 'reload' | 'readBlocked'
>
type WorkerChange = { worker: CompressionWorker; action: CompressionWorkerAction }

export function useCompressionWorkerLifecycle(overview: WorkerOverview) {
  const { toast, notify } = useToast()
  const [workerFeedback, setWorkerFeedback] = useState<Feedback | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<CompressionWorker | null>(null)
  const [revokeError, setRevokeError] = useState('')
  const { changingWorker, changeWorker } = useWorkerChange({
    overview,
    onStarted,
    onFinished,
    onFailed,
  })
  function onStarted() {
    setWorkerFeedback(null)
    setRevokeError('')
  }
  function onFinished({ worker, action }: WorkerChange) {
    const status = action === 'pause' ? 'paused' : action === 'resume' ? 'resumed' : 'revoked'
    notify(`${worker.name} ${status}.`)
    if (action === 'revoke') setRevokeTarget(null)
  }
  function onFailed({ action, message }: { action: CompressionWorkerAction; message: string }) {
    if (action === 'revoke') setRevokeError(message)
    else setWorkerFeedback({ text: message, error: true })
  }
  function requestWorkerAction(worker: CompressionWorker, action: CompressionWorkerAction) {
    if (action !== 'revoke') {
      void changeWorker(worker, action)
      return
    }
    onStarted()
    setRevokeTarget(worker)
  }
  function closeRevoke() {
    if (changingWorker !== null) return
    setRevokeError('')
    setRevokeTarget(null)
  }
  return {
    workerFeedback,
    setWorkerFeedback,
    toast,
    changingWorker,
    revokeTarget,
    revokeError,
    changeWorker,
    requestWorkerAction,
    closeRevoke,
  }
}

type WorkerChangeOptions = {
  overview: WorkerOverview
  onStarted: () => void
  onFinished: (change: WorkerChange) => void
  onFailed: (failure: { action: CompressionWorkerAction; message: string }) => void
}

function useWorkerChange({ overview, onStarted, onFinished, onFailed }: WorkerChangeOptions) {
  const [changingWorker, setChangingWorker] = useState<string | null>(null)
  async function changeWorker(worker: CompressionWorker, action: CompressionWorkerAction) {
    if (
      worker.id === BUILTIN_COMPRESSION_WORKER_ID ||
      changingWorker !== null ||
      overview.readBlocked
    )
      return
    setChangingWorker(worker.id)
    onStarted()
    try {
      await apiFetch(`/compression/workers/${encodeURIComponent(worker.id)}/${action}`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
      overview.setData((previous) =>
        previous
          ? { ...previous, workers: applyWorkerChange(previous.workers, { worker, action }) }
          : previous,
      )
      onFinished({ worker, action })
    } catch (reason) {
      onFailed({
        action,
        message: errorMessage(
          reason,
          'Could not change worker status. Refresh to check its current state.',
        ),
      })
      overview.reload()
    } finally {
      setChangingWorker(null)
    }
  }
  return { changingWorker, changeWorker }
}

function applyWorkerChange(workers: CompressionWorker[], { worker, action }: WorkerChange) {
  if (action === 'revoke') return workers.filter((candidate) => candidate.id !== worker.id)
  return workers.map((candidate) =>
    candidate.id === worker.id ? { ...candidate, paused: action === 'pause' } : candidate,
  )
}
