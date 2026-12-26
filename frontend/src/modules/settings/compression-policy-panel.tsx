import { AlertTriangle, Film, Image as ImageIcon, Minimize2, Replace } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { apiFetch } from '@/lib/api'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import { StorageNotice } from '@/modules/storage/storage-ui'
import type { CompressionMode, CompressionPolicy, CompressionPolicyDraft } from './compression'
import { isPolicyDirty, policyDraft, validatePolicyDraft } from './compression'

type PolicyEditorProps = {
  policy: CompressionPolicy
  setPolicy: (value: CompressionPolicy) => void
  readBlocked: boolean
}

export function CompressionPolicyPanel({
  visible,
  ...props
}: PolicyEditorProps & { visible: boolean }) {
  const { draft, updateDraft, feedback, pending, reset, save } = useCompressionPolicy(props)
  if (!visible) return null
  const changed = isPolicyDirty(draft, props.policy)
  const disabled = pending || props.readBlocked
  return (
    <form
      className="settings-compression-section storage-stack"
      onSubmit={(event) => void save(event)}
      aria-labelledby="compression-policy-title"
    >
      <h4 id="compression-policy-title" className="sr-only">
        New uploads
      </h4>
      <PolicyFields draft={draft} updateDraft={updateDraft} disabled={disabled} changed={changed} />
      <StorageNotice feedback={feedback} />
      {changed && (
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={disabled} onClick={reset}>
            Reset changes
          </Button>
          <Button type="submit" disabled={disabled}>
            {pending ? 'Saving…' : 'Save policy'}
          </Button>
        </div>
      )}
    </form>
  )
}

function useCompressionPolicy({ policy, setPolicy, readBlocked }: PolicyEditorProps) {
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [pending, setPending] = useState(false)
  const [edit, setEdit] = useState<{
    draft: CompressionPolicyDraft
    base: CompressionPolicy
  } | null>(null)
  const draft =
    edit && (edit.base === policy || isPolicyDirty(edit.draft, edit.base))
      ? edit.draft
      : policyDraft(policy)
  function updateDraft(updates: Partial<CompressionPolicyDraft>) {
    setFeedback(null)
    setEdit({ draft: { ...draft, ...updates }, base: policy })
  }
  function reset() {
    setEdit(null)
    setFeedback(null)
  }
  async function save(event: FormEvent) {
    event.preventDefault()
    if (pending || readBlocked) return
    const result = validatePolicyDraft(draft)
    if (typeof result === 'string') {
      setFeedback({ text: result, error: true })
      return
    }
    setPending(true)
    setFeedback(null)
    try {
      await apiFetch('/compression/policy', { method: 'PATCH', body: JSON.stringify(result) })
      setPolicy(result)
      setEdit(null)
      setFeedback({ text: 'Compression policy saved.' })
    } catch (reason) {
      setFeedback({
        text: errorMessage(
          reason,
          'Could not save compression policy. Refresh to check the current settings.',
        ),
        error: true,
      })
    } finally {
      setPending(false)
    }
  }
  return { draft, updateDraft, feedback, pending, reset, save }
}

type DraftFields = {
  draft: CompressionPolicyDraft
  updateDraft: (updates: Partial<CompressionPolicyDraft>) => void
}

function PolicyFields({
  draft,
  updateDraft,
  disabled,
  changed,
}: DraftFields & { disabled: boolean; changed: boolean }) {
  return (
    <fieldset className="policy-rows" disabled={disabled}>
      <label className="policy-row">
        <Minimize2 aria-hidden="true" size={18} />
        <span>
          Automatic compression
          <span className="storage-meta block">Only files larger than the limits below.</span>
        </span>
        <input
          type="checkbox"
          role="switch"
          className="policy-switch"
          checked={draft.automatic}
          onChange={(event) => updateDraft({ automatic: event.target.checked })}
        />
      </label>
      <PolicyLimit
        label="Images"
        icon={ImageIcon}
        value={draft.imageMiB}
        onChange={(imageMiB) => updateDraft({ imageMiB })}
      />
      <PolicyLimit
        label="Videos"
        icon={Film}
        value={draft.videoMiB}
        onChange={(videoMiB) => updateDraft({ videoMiB })}
      />
      <PolicyMode mode={draft.mode} onChange={(mode) => updateDraft({ mode })} />
      {changed && <p className="storage-meta">Changes apply to future jobs only.</p>}
    </fieldset>
  )
}

function PolicyLimit({
  label,
  icon: Icon,
  value,
  onChange,
}: {
  label: string
  icon: typeof Film
  value: string
  onChange: (value: string) => void
}) {
  return (
    <label className="policy-row">
      <Icon aria-hidden="true" size={18} />
      <span>
        {label}
        <span className="storage-meta block">Larger than</span>
      </span>
      <span className="policy-limit">
        <Input
          inputMode="numeric"
          pattern="[0-9]+"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        MiB
      </span>
    </label>
  )
}

function PolicyMode({
  mode,
  onChange,
}: {
  mode: CompressionMode
  onChange: (mode: CompressionMode) => void
}) {
  return (
    <>
      <label className="policy-row policy-mode">
        <Replace aria-hidden="true" size={18} />
        <span>
          After compression
          <span className="storage-meta block">
            {mode === 'review'
              ? 'Review within seven days. Originals stay until you approve.'
              : 'Verified outputs replace originals automatically.'}
          </span>
        </span>
        <select value={mode} onChange={(event) => onChange(event.target.value as CompressionMode)}>
          <option value="review">Review before replacing</option>
          <option value="replace">Replace automatically</option>
        </select>
      </label>
      {mode === 'replace' && (
        <div className="settings-compression-warning" role="note">
          <AlertTriangle size={17} aria-hidden="true" />
          <p>
            Automatic replacement permanently deletes originals after verification. This cannot be
            undone.
          </p>
        </div>
      )}
    </>
  )
}
