import { useVisibleToken } from './settings-panel'
import { type FormEvent, useState } from 'react'
import { apiFetch } from '@/lib/api'
import type { Feedback } from '@/modules/storage/storage-feedback'
import {
  type CompressionTask,
  type CompressionWorkerDraft,
  compressionTasks,
  validateCompressionWorkerDraft,
} from './compression'
import { hasIssuedWorkerToken } from './worker-registration'

type RegistrationOptions = {
  reload: () => void
  readBlocked: boolean
  onSuccess: (value: Feedback) => void
}
type WorkerConfig = Exclude<ReturnType<typeof validateCompressionWorkerDraft>, string>
const blankWorkerDraft = (): CompressionWorkerDraft => ({ name: '', tasks: [] })

export function useCompressionRegistration(options: RegistrationOptions) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(blankWorkerDraft)
  const [trusted, setTrusted] = useState(false)
  const [error, setError] = useState('')
  const token = useIssuedCompressionToken()
  const attempt = useRegistrationAttempt({ ...options, onToken: acceptToken })

  function reset(isOpen: boolean) {
    setOpen(isOpen)
    setError('')
    setDraft(blankWorkerDraft())
    setTrusted(false)
    attempt.clearFailure()
  }
  function acceptToken(value: { name: string; token: string }) {
    reset(false)
    token.show(value)
  }
  function updateDraft(update: Partial<CompressionWorkerDraft>) {
    setError('')
    setDraft((previous) => ({ ...previous, ...update }))
  }
  function toggleTask(task: CompressionTask, checked: boolean) {
    const selected = new Set(draft.tasks)
    if (checked) selected.add(task)
    else selected.delete(task)
    const tasks = compressionTasks.filter((candidate) => selected.has(candidate))
    updateDraft({ tasks })
  }
  return {
    open,
    draft,
    trusted,
    setTrusted,
    error: attempt.failure || error,
    token,
    attempt,
    updateDraft,
    toggleTask,
    submit: createRegistrationSubmit({ draft, trusted, setError, register: attempt.register }),
    openRegister: () => {
      if (!options.readBlocked) reset(true)
    },
    closeRegister: () => {
      if (!attempt.pending) reset(false)
    },
  }
}

function createRegistrationSubmit({
  draft,
  trusted,
  setError,
  register,
}: {
  draft: CompressionWorkerDraft
  trusted: boolean
  setError: (error: string) => void
  register: (config: WorkerConfig) => Promise<void>
}) {
  return (event: FormEvent) => {
    event.preventDefault()
    if (!trusted) {
      setError('Confirm that you trust this worker before registering it.')
      return
    }
    const config = validateCompressionWorkerDraft(draft)
    if (typeof config === 'string') {
      setError(config)
      return
    }
    setError('')
    void register(config)
  }
}

function useRegistrationAttempt({
  reload,
  readBlocked,
  onSuccess,
  onToken,
}: RegistrationOptions & { onToken: (value: IssuedToken) => void }) {
  const [phase, setPhase] = useState<'idle' | 'pending' | 'failed'>('idle')
  async function register(config: WorkerConfig) {
    if (readBlocked || phase !== 'idle') return
    setPhase('pending')
    try {
      const registration = await apiFetch<{ token: string }>('/compression/workers', {
        method: 'POST',
        cache: 'no-store',
        body: JSON.stringify({ ...config, trusted: true }),
      })
      if (!hasIssuedWorkerToken(registration)) throw new Error('Registration returned no token')
      onToken({ name: config.name, token: registration.token })
      onSuccess({ text: `${config.name} registered.` })
    } catch {
      setPhase('failed')
    } finally {
      reload()
    }
  }
  const failure =
    phase === 'failed'
      ? 'Could not confirm registration. Check the workers list before trying again. If a worker was created, revoke it before registering a replacement.'
      : ''
  return { pending: phase === 'pending', failure, register, clearFailure: () => setPhase('idle') }
}

type IssuedToken = { name: string; token: string }

function useIssuedCompressionToken() {
  const [session, setSession] = useVisibleToken<{
    issued: IssuedToken
    state: 'idle' | 'copied' | 'error'
  }>()
  const issued = session?.issued ?? null
  function show(value: IssuedToken | null) {
    setSession(value ? { issued: value, state: 'idle' } : null)
  }
  async function copy() {
    if (!issued) return
    try {
      await navigator.clipboard.writeText(issued.token)
      setSession((current) =>
        current?.issued === issued ? { ...current, state: 'copied' } : current,
      )
    } catch {
      setSession((current) =>
        current?.issued === issued ? { ...current, state: 'error' } : current,
      )
    }
  }
  return {
    issued,
    copyState: session?.state ?? 'idle',
    show,
    copy,
  }
}
