import { useCallback, useEffect, useRef, useState, type Dispatch, type FormEvent, type RefObject, type SetStateAction } from 'react'
import { validateWorkerDraft, type AiProfile, type DraftGrant, type ImageWorker } from './machine-learning'
import { api } from './settings-ml-api'

export type GrantForm = DraftGrant & { formId: number }
export type WorkerDraftState = { name: string; grants: GrantForm[]; maxConcurrency: string }
export type Registration = { expiresAt: string; token: string | null }

const initialDraft = (): WorkerDraftState => ({
  name: '', grants: [fieldsWithId(0)], maxConcurrency: '1',
})

export function useWorkerDraft() {
  const [draft, setDraft] = useState<WorkerDraftState>(initialDraft)
  const nextGrantId = useRef(1)
  const [faceConsent, setFaceConsent] = useState(false)
  const grantsFace = draft.grants.some(grant => grant.task === 'face.analysis')

  function updateGrant(formId: number, fields: Partial<DraftGrant>) {
    setFaceConsent(false)
    setDraft(previous => ({ ...previous, grants: previous.grants.map(grant => grant.formId === formId ? { ...grant, ...fields } : grant) }))
  }
  function addGrant() {
    const formId = nextGrantId.current++
    setFaceConsent(false)
    setDraft(previous => ({ ...previous, grants: [...previous.grants, { ...fieldsWithId(formId) }] }))
  }
  function removeGrant(formId: number) {
    setFaceConsent(false)
    setDraft(previous => ({ ...previous, grants: previous.grants.filter(grant => grant.formId !== formId) }))
  }
  function changeField(key: 'name' | 'maxConcurrency', value: string) {
    setDraft(previous => ({ ...previous, [key]: value }))
  }
  return { draft, faceConsent, setFaceConsent, grantsFace, updateGrant, addGrant, removeGrant, changeField }
}

function fieldsWithId(formId: number): GrantForm {
  return { task: '', profileId: '', formId }
}

type RequestOptions = {
  draft: WorkerDraftState
  profiles: readonly AiProfile[]
  faceConsent: boolean
  onRegistered: (worker: ImageWorker) => void
  onUnconfirmed: () => void
}

export function useRegistrationRequest({ draft, profiles, faceConsent, onRegistered, onUnconfirmed }: RequestOptions) {
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [attemptFailed, setAttemptFailed] = useState(false)
  const [registration, setRegistration] = useState<Registration | null>(null)
  const request = useRef<AbortController | null>(null)
  const abort = useCallback(() => { request.current?.abort() }, [])

  async function register(event: FormEvent) {
    event.preventDefault()
    if (request.current !== null || attemptFailed || registration !== null) return
    const config = validateWorkerDraft(draft, profiles)
    if (typeof config === 'string') { setError(config); return }
    await submitRegistration({
      config, faceConsent, request, setError, setSaving, setAttemptFailed, setRegistration,
      onRegistered, onUnconfirmed,
    })
  }
  return { error, saving, attemptFailed, registration, setRegistration, request, abort, register }
}

function hasEnrollmentToken(value: string | null | undefined): value is string {
  return typeof value === 'string' && value !== ''
}

async function submitRegistration({ config, faceConsent, request, setError, setSaving, setAttemptFailed, setRegistration, onRegistered, onUnconfirmed }: {
  config: Exclude<ReturnType<typeof validateWorkerDraft>, string>
  faceConsent: boolean
  request: RefObject<AbortController | null>
  setError: Dispatch<SetStateAction<string>>
  setSaving: Dispatch<SetStateAction<boolean>>
  setAttemptFailed: Dispatch<SetStateAction<boolean>>
  setRegistration: Dispatch<SetStateAction<Registration | null>>
  onRegistered: (worker: ImageWorker) => void
  onUnconfirmed: () => void
}) {
  setError('')
  setSaving(true)
  const controller = new AbortController()
  request.current = controller
  try {
    const { worker, enrollmentToken } = await api.register({ ...config, faceConsent: faceConsent ? true : undefined }, controller.signal)
    if (controller.signal.aborted) return
    onRegistered(worker)
    const expiry = worker.enrollmentExpiresAt
    if (expiry === null || expiry === '' || !Number.isFinite(Date.parse(expiry)) || !hasEnrollmentToken(enrollmentToken)) {
      setAttemptFailed(true)
      setError('The worker was added, but no valid enrollment token was received. Close this window and revoke that worker before registering a replacement.')
      return
    }
    setRegistration({ expiresAt: expiry, token: Date.parse(expiry) > Date.now() ? enrollmentToken : null })
  } catch {
    if (controller.signal.aborted) return
    setAttemptFailed(true)
    setError('Could not confirm registration. Close this window and check your workers. If a pending worker was created, revoke it before registering a replacement.')
    onUnconfirmed()
  } finally {
    request.current = null
    setSaving(false)
  }
}

export function usePagehideClose({ onClose, abort, tokenField }: {
  onClose: () => void
  abort: () => void
  tokenField: RefObject<HTMLLabelElement | null>
}) {
  useEffect(() => {
    function forgetToken() {
      // WHY: The browser can freeze the page before React commits the dialog close.
      const input = tokenField.current?.querySelector('input')
      if (input) {
        input.defaultValue = ''
        input.value = ''
      }
      abort()
      onClose()
    }
    window.addEventListener('pagehide', forgetToken)
    return () => { window.removeEventListener('pagehide', forgetToken); abort() }
  }, [onClose, abort, tokenField])
}

export function useTokenExpiry({ expiresAt, confirmation, setRegistration }: {
  expiresAt: string | undefined
  confirmation: RefObject<HTMLParagraphElement | null>
  setRegistration: Dispatch<SetStateAction<Registration | null>>
}) {
  useEffect(() => {
    if (expiresAt === undefined || expiresAt === '') return
    confirmation.current?.focus()
    const timer = window.setTimeout(() => setRegistration({ expiresAt, token: null }), Math.max(0, Date.parse(expiresAt) - Date.now()))
    return () => window.clearTimeout(timer)
  }, [expiresAt, confirmation, setRegistration])
}
