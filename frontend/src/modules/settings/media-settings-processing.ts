import { useState, type Dispatch, type SetStateAction } from 'react'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { notifyMediaChanged, type AutomationDraft, type MediaOverview, type PolicyPatch } from './media'

type AutomationEditorOptions = {
  data: MediaOverview | null
  setData: Dispatch<SetStateAction<MediaOverview | null>>
  loading: boolean
  hasError: boolean
  refresh: () => Promise<void>
  savePolicy: (patch: PolicyPatch) => Promise<void>
}

type BackfillOptions = {
  data: MediaOverview | null
  loading: boolean
  hasError: boolean
  savingAutomation: boolean
  refresh: () => Promise<void>
  start: () => Promise<void>
}

export function useAutomationEditor({ data, setData, loading, hasError, refresh, savePolicy }: AutomationEditorOptions) {
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [saving, setSaving] = useState(false)
  const disabled = saving || loading || hasError

  async function change(field: keyof AutomationDraft, checked: boolean) {
    if (!data || disabled) return
    const patch: PolicyPatch = { [field]: checked }
    setSaving(true)
    setFeedback(null)
    setData(previous => previous ? { ...previous, policy: { ...previous.policy, ...patch } } : previous)
    try {
      await savePolicy(patch)
      notifyMediaChanged()
    } catch {
      setData(previous => previous ? { ...previous, policy: { ...previous.policy, [field]: field === 'imageEnabled' ? data.policy.imageEnabled : data.policy.videoEnabled } } : previous)
      setFeedback({ text: 'Could not save automatic generation. Refresh to check the current policy.', error: true })
      void refresh()
    } finally {
      setSaving(false)
    }
  }

  return { automation: data?.policy ?? null, feedback, saving, disabled, change }
}

export function useBackfillAction({ data, loading, hasError, savingAutomation, refresh, start }: BackfillOptions) {
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const readBlocked = loading || hasError
  const actionsDisabled = readBlocked || busy || savingAutomation

  async function startBackfill() {
    if (data === null || busy || savingAutomation || readBlocked || data.policy.backfillActive) return
    setBusy(true)
    setFeedback(null)
    try {
      await start()
      setFeedback({ text: 'Backfill started. Missing thumbnails are queued in bounded, resumable batches.' })
      notifyMediaChanged()
    } catch {
      setFeedback({ text: 'Could not start backfill. Refresh to check its current state.', error: true })
      void refresh()
    } finally {
      setBusy(false)
    }
  }

  return { busy, feedback, actionsDisabled, startBackfill }
}
