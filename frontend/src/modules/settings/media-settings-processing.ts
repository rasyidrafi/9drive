import { useState, type Dispatch, type SetStateAction } from 'react'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { buildAutomationPatch, isAutomationDirty, notifyMediaChanged, type AutomationDraft, type MediaOverview, type PolicyPatch } from './media'

type AutomationEditorOptions = {
  data: MediaOverview | null
  setData: Dispatch<SetStateAction<MediaOverview | null>>
  loading: boolean
  hasError: boolean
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

export function useAutomationEditor({ data, setData, loading, hasError, savePolicy }: AutomationEditorOptions) {
  const [draft, setDraft] = useState<AutomationDraft | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [saving, setSaving] = useState(false)
  const saved = data?.policy ?? null
  const automation = draft ?? saved
  const dirty = saved !== null && automation !== null && isAutomationDirty(automation, saved)
  const disabled = saving || loading || hasError

  function change(field: keyof AutomationDraft, checked: boolean) {
    if (saved === null || automation === null || disabled) return
    const next = { imageEnabled: automation.imageEnabled, videoEnabled: automation.videoEnabled, [field]: checked }
    setDraft(isAutomationDirty(next, saved) ? next : null)
    setFeedback(null)
  }

  function reset() {
    setDraft(null)
    setFeedback(null)
  }

  async function save() {
    if (saved === null || automation === null || !dirty || disabled) return
    const patch = buildAutomationPatch(automation, saved)
    setSaving(true)
    setFeedback(null)
    try {
      await savePolicy(patch)
      setData(previous => previous ? { ...previous, policy: { ...previous.policy, ...patch } } : previous)
      setDraft(null)
      setFeedback({ text: 'Thumbnail settings saved.' })
      notifyMediaChanged()
    } catch {
      setFeedback({ text: 'Could not save thumbnail settings. Try again.', error: true })
    } finally {
      setSaving(false)
    }
  }

  return { automation, dirty, feedback, saving, disabled, change, reset, save }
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
