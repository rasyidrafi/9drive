import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import { type CompressionPolicy, type CompressionPolicyDraft, isPolicyDirty, policyDraft, validatePolicyDraft } from './compression'

type Options = { policy: CompressionPolicy; setPolicy: (policy: CompressionPolicy) => void; readBlocked: boolean }

export function useCompressionPolicyAutosave({ policy, setPolicy, readBlocked }: Options) {
  const [draft, setDraft] = useState(() => policyDraft(policy))
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const draftRef = useRef(draft)
  const desired = useRef(policy)
  const confirmed = useRef(policy)
  const running = useRef(false)
  const blocked = useRef(readBlocked)
  const setPolicyRef = useRef(setPolicy)
  useEffect(() => {
    setPolicyRef.current = setPolicy
    blocked.current = readBlocked
  }, [readBlocked, setPolicy])

  useEffect(() => {
    if (running.current || desired.current !== confirmed.current) return
    if (isPolicyDirty(draftRef.current, confirmed.current)) return
    confirmed.current = policy
    desired.current = policy
    draftRef.current = policyDraft(policy)
    setDraft(draftRef.current)
  }, [policy])

  const flush = useCallback(async function saveLatest(): Promise<void> {
    if (running.current || blocked.current) return
    running.current = true
    const target = desired.current
    try {
      await apiFetch('/compression/policy', { method: 'PATCH', body: JSON.stringify(target) })
      confirmed.current = target
      setPolicyRef.current(target)
    } catch (reason) {
      if (target === desired.current) {
        setFeedback({ text: errorMessage(reason, 'Could not save compression policy. Retry to confirm the current settings.'), error: true })
      }
    } finally {
      running.current = false
    }
    // WHY: These full-policy writes must be serialized, including when a previous response was lost.
    if (target !== desired.current) await saveLatest()
  }, [])

  useEffect(() => {
    if (!readBlocked && desired.current !== confirmed.current) void flush()
  }, [readBlocked, flush])

  function updateDraft(updates: Partial<CompressionPolicyDraft>) {
    const next = { ...draftRef.current, ...updates }
    draftRef.current = next
    setDraft(next)
    // WHY: Save just the edited field over the last valid draft, not an unfinished sibling input.
    const result = validatePolicyDraft({ ...policyDraft(desired.current), ...updates })
    if (typeof result === 'string' || !isPolicyDirty(policyDraft(result), desired.current)) return
    setFeedback(null)
    desired.current = result
    void flush()
  }

  function retry() {
    setFeedback(null)
    void flush()
  }

  const validation = validatePolicyDraft(draft)
  return { draft, updateDraft, feedback, retry, validation: typeof validation === 'string' ? validation : '' }
}
