import { useState, type Dispatch, type FormEvent, type SetStateAction } from 'react'
import type { Feedback } from '@/modules/storage/storage-feedback'
import {
  buildAutomationPatch,
  isAutomationDirty,
  notifyMediaChanged,
  type AutomationDraft,
  type MediaOverview,
  type PolicyPatch,
} from './media'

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

function automationEditorDirty(data: MediaOverview | null, automation: AutomationDraft | null) {
  if (data === null || automation === null) return false
  return isAutomationDirty(automation, data.policy)
}

function automationTurnsOff(data: MediaOverview | null, automation: AutomationDraft | null) {
  if (data === null || automation === null) return false
  return (data.policy.imageEnabled && !automation.imageEnabled) || (data.policy.videoEnabled && !automation.videoEnabled)
}

function savedAutomation(data: MediaOverview | null): AutomationDraft | null {
  return data ? { imageEnabled: data.policy.imageEnabled, videoEnabled: data.policy.videoEnabled } : null
}

function selectAutomationDraft(draft: AutomationDraft | null, saved: AutomationDraft | null) {
  if (draft === null || saved === null) return saved
  return isAutomationDirty(draft, saved) ? draft : saved
}

function changedAutomation({ automation, field, checked }: {
  automation: AutomationDraft; field: keyof AutomationDraft; checked: boolean
}) {
  return field === 'imageEnabled' ? { ...automation, imageEnabled: checked } : { ...automation, videoEnabled: checked }
}

function useAutomationDraft(data: MediaOverview | null) {
  const [draft, setDraft] = useState<AutomationDraft | null>(null)
  const saved = savedAutomation(data)
  return { automation: selectAutomationDraft(draft, saved), setDraft }
}

export function useAutomationEditor({ data, setData, loading, hasError, refresh, savePolicy }: AutomationEditorOptions) {
  const { automation, setDraft } = useAutomationDraft(data)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [saving, setSaving] = useState(false)
  const readBlocked = loading || hasError
  const disabled = saving || readBlocked
  const automationDirty = automationEditorDirty(data, automation)
  const turningOff = automationTurnsOff(data, automation)

  async function save(event: FormEvent) {
    event.preventDefault()
    if (data === null || automation === null || disabled) return
    const patch = buildAutomationPatch(automation, data.policy)
    if (Object.keys(patch).length === 0) return
    setSaving(true)
    setFeedback(null)
    try {
      await savePolicy(patch)
      setData((previous) => previous ? { ...previous, policy: { ...previous.policy, ...patch } } : previous)
      setDraft({ ...automation, ...patch })
      setFeedback({ text: 'Automatic generation saved.' })
      notifyMediaChanged()
    } catch {
      setFeedback({ text: 'Could not save automatic generation. Refresh to check the current policy.', error: true })
      void refresh()
    } finally {
      setSaving(false)
    }
  }

  function reset() {
    if (data === null) return
    setDraft(savedAutomation(data))
    setFeedback(null)
  }

  function change(field: keyof AutomationDraft, checked: boolean) {
    if (automation === null) return
    setFeedback(null)
    setDraft(changedAutomation({ automation, field, checked }))
  }

  return { automation, automationDirty, turningOff, feedback, saving, disabled, save, reset, change }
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
