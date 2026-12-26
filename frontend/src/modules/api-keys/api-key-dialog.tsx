import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Clipboard, Eye, EyeOff, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { createApiKey, revokeApiKey, type ApiKey } from './api-keys'
import { useClipboardStatus } from './use-clipboard-status'

export type KeyAction = { type: 'create' } | { type: 'revoke'; key: ApiKey }

const dialogCopy = {
  create: { title: 'Create API key', description: 'Choose a name that helps you tell which script or service uses this key.' },
  revoke: { title: 'Revoke API key?', description: 'Apps using this key will no longer be able to upload. This can’t be undone.' },
  secret: { title: 'Save your API key', description: 'You won’t be able to see this key again after you close this dialog. Keep it somewhere secure.' },
}

function SecretDisplay({ secret, onClose }: { secret: string; onClose: () => void }) {
  const [showSecret, setShowSecret] = useState(false)
  const { status, copy } = useClipboardStatus()
  return (
    <div className="grid gap-3">
      <div className="api-secret">
        <ShieldCheck size={18} aria-hidden="true" className="shrink-0 text-accent" />
        {showSecret ? <code className="min-w-0 select-all wrap-anywhere">{secret}</code> : <span className="text-dim">Key hidden</span>}
      </div>
      <div className="api-dialog-actions">
        <Button autoFocus variant="outline" type="button" onClick={() => setShowSecret((shown) => !shown)}>
          {showSecret ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}{showSecret ? 'Hide key' : 'Show key'}
        </Button>
        <Button type="button" onClick={() => void copy(secret, { label: 'API key', failure: 'Could not copy. Show the key to select and copy it manually.' })}><Clipboard size={16} aria-hidden="true" />Copy key</Button>
        <Button variant="ghost" type="button" onClick={onClose}>Done</Button>
      </div>
      <p role="status" className="text-sm text-dim">{status}</p>
    </div>
  )
}

type ActionProps = {
  action: KeyAction; onClose: () => void; onCreate: (key: ApiKey) => void; onRevoke: (id: string) => void
}

function submittedName(form: HTMLFormElement) {
  const name = new FormData(form).get('keyName')
  return typeof name === 'string' ? name.trim() : ''
}

async function applyKeyAction({ action, name, signal, onCreate, onRevoke, setSecret }: Pick<ActionProps, 'action' | 'onCreate' | 'onRevoke'> & {
  name: string; signal: AbortSignal; setSecret: (secret: string) => void
}) {
  if (action.type === 'create') {
    const data = await createApiKey(name, signal)
    if (signal.aborted) return
    onCreate(data.apiKey)
    setSecret(data.secret)
  } else {
    await revokeApiKey(action.key.id, signal)
    if (!signal.aborted) onRevoke(action.key.id)
  }
}

function useKeyAction({ action, onCreate, onRevoke }: ActionProps) {
  const [secret, setSecret] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending.current !== null) return
    const name = submittedName(event.currentTarget)
    if (action.type === 'create' && name === '') {
      setError('Enter a name for this API key.')
      return
    }
    const controller = new AbortController()
    pending.current = controller
    const { signal } = controller
    setBusy(true)
    setError('')
    try {
      await applyKeyAction({ action, name, signal, onCreate, onRevoke, setSecret })
    } catch {
      if (!signal.aborted) setError(`Could not ${action.type} the API key. Check your connection and try again.`)
    } finally {
      pending.current = null
      setBusy(false)
    }
  }

  return { secret, error, busy, submit }
}

function KeyActionForm({ action, busy, error, onClose, onSubmit }: {
  action: KeyAction; busy: boolean; error: string; onClose: () => void; onSubmit: (event: FormEvent<HTMLFormElement>) => Promise<void>
}) {
  const creating = action.type === 'create'
  const submitLabel = creating ? 'Create key' : 'Revoke key'
  const busyLabel = creating ? 'Creating…' : 'Revoking…'
  return (
    <form className="grid gap-4" aria-busy={busy} onSubmit={(event) => void onSubmit(event)}>
      {creating ? <label className="grid gap-2 font-semibold">Key name
        <Input autoFocus required name="keyName" maxLength={191} disabled={busy} autoComplete="off" />
      </label> : <p className="api-code font-semibold wrap-anywhere">{action.key.name}</p>}
      {error !== '' && <p className="text-sm text-danger" role="alert">{error}</p>}
      <div className="api-dialog-actions">
        <Button autoFocus={!creating} variant="outline" type="button" disabled={busy} onClick={onClose}>Cancel</Button>
        <Button variant={creating ? 'default' : 'danger'} type="submit" disabled={busy}>{busy ? busyLabel : submitLabel}</Button>
      </div>
    </form>
  )
}

export function ApiKeyDialog(props: ActionProps) {
  const { secret, error, busy, submit } = useKeyAction(props)
  function close() {
    if (!busy) props.onClose()
  }
  return (
    <Dialog open {...dialogCopy[secret === null ? props.action.type : 'secret']} onClose={close}>
      {secret === null
        ? <KeyActionForm action={props.action} busy={busy} error={error} onClose={close} onSubmit={submit} />
        : <SecretDisplay secret={secret} onClose={close} />}
    </Dialog>
  )
}
