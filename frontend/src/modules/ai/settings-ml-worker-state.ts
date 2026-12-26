import { useCallback, useState } from 'react'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { useToast } from '@/components/ui/toast'
import { isExactTarget, workerActions, type ImageWorker, type WorkerAction, type Target } from './machine-learning'
import { api } from './settings-ml-api'
import type { Snapshot } from './settings-ml-snapshot'
import { workerStatusLabel } from './settings-ml-worker-presentation'

type WorkersSnapshot = Snapshot<{ workers: ImageWorker[] }>

function upsertWorker(previous: { workers: ImageWorker[] } | null, worker: ImageWorker) {
  const list = previous?.workers ?? []
  return { workers: list.some(row => row.id === worker.id) ? list.map(row => row.id === worker.id ? worker : row) : [worker, ...list] }
}

export function useWorkerChanges({ workers, externalWorkers, jobs, runner, builtins }: {
  workers: WorkersSnapshot
  externalWorkers: WorkersSnapshot
  jobs: { reload: () => void }
  runner: { getSnapshot: () => { target: Target | null }; pause: () => void }
  builtins: { reload: () => void }
}) {
  const [revoke, setRevoke] = useState<ImageWorker | null>(null)
  const [changing, setChanging] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const { toast, notify } = useToast()
  const [register, setRegister] = useState(false)
  const closeRegistration = useCallback(() => setRegister(false), [])

  function saveWorker(worker: ImageWorker) {
    workers.setData(previous => upsertWorker(previous, worker))
    externalWorkers.setData(previous => upsertWorker(previous, worker))
  }

  function reloadWorkers() {
    builtins.reload()
    externalWorkers.reload()
    workers.reload()
  }

  async function changeStatus(worker: ImageWorker, action: WorkerAction) {
    if (changing !== null || !workerActions(worker.status).includes(action)) return
    setChanging(worker.id)
    setFeedback(null)
    const runningTarget = runner.getSnapshot().target
    if (runningTarget !== null && isExactTarget(runningTarget) && runningTarget.workerId === worker.id && action !== 'active') runner.pause()
    try {
      const { worker: updated } = await api.changeWorker(worker.id, action)
      saveWorker(updated)
      setRevoke(null)
      notify(`${updated.name}: ${workerStatusLabel(updated.status)}.`)
      jobs.reload()
    } catch {
      setFeedback({ text: 'Could not change worker status. Refresh the worker list to check its current status.', error: true })
    } finally {
      setChanging(null)
    }
  }

  function requestRevoke(worker: ImageWorker) {
    setFeedback(null)
    setRevoke(worker)
  }

  return {
    register, setRegister, revoke, setRevoke, changing, feedback, setFeedback, toast,
    saveWorker, reloadWorkers, changeStatus, requestRevoke,
    closeRevoke: () => { if (changing === null) { setFeedback(null); setRevoke(null) } },
    closeRegistration,
  }
}
