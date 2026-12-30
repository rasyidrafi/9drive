import { useState } from 'react'
import { apiFetch } from '@/lib/api'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import { type CompressionPolicy, type CompressionPolicyDraft, isPolicyDirty, policyDraft, validatePolicyDraft } from './compression'

type Options = { policy: CompressionPolicy; setPolicy: (policy: CompressionPolicy) => void; readBlocked: boolean }

export function useCompressionPolicyEditor({ policy, setPolicy, readBlocked }: Options) {
  const [edits, setEdits] = useState<CompressionPolicyDraft | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [saving, setSaving] = useState(false)
  const draft = edits ?? policyDraft(policy)
  const dirty = isPolicyDirty(draft, policy)
  const validated = validatePolicyDraft(draft)
  const disabled = readBlocked || saving

  function updateDraft(updates: Partial<CompressionPolicyDraft>) {
    if (disabled) return
    const next = { ...draft, ...updates }
    setEdits(isPolicyDirty(next, policy) ? next : null)
    setFeedback(null)
  }

  function reset() {
    setEdits(null)
    setFeedback(null)
  }

  async function save() {
    if (disabled || !dirty || typeof validated === 'string') return
    setSaving(true)
    setFeedback(null)
    try {
      await apiFetch('/compression/policy', { method: 'PATCH', body: JSON.stringify({ ...validated, ...(validated.mode === 'replace' ? { confirmDeleteOriginal: true } : {}) }) })
      setPolicy(validated)
      setEdits(null)
      setFeedback({ text: 'Compression settings saved.' })
    } catch (reason) {
      setFeedback({ text: errorMessage(reason, 'Could not save compression settings. Try again.'), error: true })
    } finally {
      setSaving(false)
    }
  }

  return { draft, dirty, updateDraft, feedback, disabled, saving, reset, save, validation: typeof validated === 'string' ? validated : '' }
}
