import { useVisibleToken } from './settings-panel'
import { useState, type Dispatch, type FormEvent, type SetStateAction } from 'react'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { useToast } from '@/components/ui/toast'
import {
  mediaTasks,
  notifyMediaChanged,
  type MediaOverview,
  type MediaWorker,
  type MediaWorkerConfig,
  type MediaWorkerDraft,
  type MediaWorkerRegistration,
  type MediaWorkerStatus,
} from './media'

type WorkerLifecycleOptions = {
  setData: Dispatch<SetStateAction<MediaOverview | null>>
  loading: boolean
  hasError: boolean
  refresh: () => Promise<void>
  updateWorker: (worker: MediaWorker, status: MediaWorkerStatus) => Promise<void>
}

type RegistrationFormOptions = {
  validateDraft: (draft: MediaWorkerDraft) => MediaWorkerConfig | string
  onSubmit: (config: MediaWorkerConfig) => Promise<MediaWorkerRegistration>
  onRegistered: (registration: MediaWorkerRegistration) => void
  onFailed: () => void
}

function blankWorkerDraft(): MediaWorkerDraft {
  return { name: '', tasks: [], maxConcurrency: '1' }
}

export function useIssuedWorkerToken() {
  const [issued, setIssued] = useVisibleToken<MediaWorkerRegistration>()
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle')

  async function copyToken() {
    if (issued === null) return
    try {
      await navigator.clipboard.writeText(issued.token)
      setCopyState('copied')
    } catch {
      setCopyState('error')
    }
  }

  function show(registration: MediaWorkerRegistration) {
    setIssued(registration)
    setCopyState('idle')
  }

  function close() {
    setIssued(null)
    setCopyState('idle')
  }

  return { issued, copyState, copyToken, show, close }
}

export function useWorkerLifecycle({ setData, loading, hasError, refresh, updateWorker }: WorkerLifecycleOptions) {
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const { toast, notify } = useToast()
  const [changingWorker, setChangingWorker] = useState<string | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<MediaWorker | null>(null)
  const [revokeError, setRevokeError] = useState('')
  const readBlocked = loading || hasError

  async function changeStatus(worker: MediaWorker, status: MediaWorkerStatus) {
    if (changingWorker !== null || readBlocked) return
    setChangingWorker(worker.id)
    setFeedback(null)
    setRevokeError('')
    try {
      await updateWorker(worker, status)
      setData((previous) => previous ? {
        ...previous,
        workers: previous.workers.map((candidate) => candidate.id === worker.id ? { ...candidate, status } : candidate),
      } : previous)
      const message = status === 'paused' ? `${worker.name} paused.` : status === 'active' ? `${worker.name} resumed.` : `${worker.name} revoked.`
      notify(message)
      if (status === 'revoked') setRevokeTarget(null)
      notifyMediaChanged()
    } catch {
      const message = 'Could not change worker status. Refresh to check its current state.'
      if (status === 'revoked') setRevokeError(message)
      else setFeedback({ text: message, error: true })
      void refresh()
    } finally {
      setChangingWorker(null)
    }
  }

  function requestRevoke(worker: MediaWorker) {
    setFeedback(null)
    setRevokeError('')
    setRevokeTarget(worker)
  }

  function closeRevoke() {
    if (changingWorker === null) {
      setRevokeError('')
      setRevokeTarget(null)
    }
  }

  return { feedback, toast, setFeedback, changingWorker, revokeTarget, revokeError, changeStatus, requestRevoke, closeRevoke }
}

export function useRegisterWorkerForm({ validateDraft, onSubmit, onRegistered, onFailed }: RegistrationFormOptions) {
  const [draft, setDraft] = useState<MediaWorkerDraft>(blankWorkerDraft)
  const [error, setError] = useState('')
  const [failed, setFailed] = useState(false)
  const [registering, setRegistering] = useState(false)
  const registeredTasks = new Set(draft.tasks)

  function changeName(name: string) {
    setError('')
    setDraft((previous) => ({ ...previous, name }))
  }

  function changeConcurrency(maxConcurrency: string) {
    setError('')
    setDraft((previous) => ({ ...previous, maxConcurrency }))
  }

  function toggleTask(task: MediaWorkerDraft['tasks'][number], checked: boolean) {
    setError('')
    setDraft((previous) => {
      const selected = new Set(previous.tasks)
      if (checked) selected.add(task)
      else selected.delete(task)
      return { ...previous, tasks: mediaTasks.filter((candidate) => selected.has(candidate)) }
    })
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (registering || failed) return
    const config = validateDraft(draft)
    if (typeof config === 'string') {
      setError(config)
      return
    }
    setRegistering(true)
    setError('')
    try {
      const registration = await onSubmit(config)
      setRegistering(false)
      onRegistered(registration)
    } catch {
      setFailed(true)
      setError('Could not confirm registration. Check the workers list before trying again. If a worker was created, revoke it before registering a replacement.')
      setRegistering(false)
      onFailed()
    }
  }

  return { draft, registeredTasks, error, failed, registering, changeName, changeConcurrency, toggleTask, submit }
}
