import { useState, type Dispatch, type FormEvent, type SetStateAction } from 'react'
import type { Feedback } from '@/modules/storage/storage-feedback'
import {
  buildRoutingPatch,
  isRoutingDirty,
  notifyMediaChanged,
  type MediaOverview,
  type PolicyPatch,
  type RoutingDraft,
  type RoutingMode,
} from './media'

type RoutingEditorOptions = {
  data: MediaOverview | null
  setData: Dispatch<SetStateAction<MediaOverview | null>>
  loading: boolean
  hasError: boolean
  refresh: () => Promise<void>
  savePolicy: (patch: PolicyPatch) => Promise<void>
}

function routingEditorDirty(data: MediaOverview | null, routing: RoutingDraft | null) {
  if (data === null || routing === null) return false
  return isRoutingDirty(routing, data.policy)
}

function routingDraftFor(draft: RoutingDraft | null, saved: RoutingDraft | null) {
  if (draft === null || saved === null) return saved
  return isRoutingDirty(draft, saved) ? draft : saved
}

function useRoutingDraftSync(data: MediaOverview | null) {
  const [draft, setDraft] = useState<RoutingDraft | null>(null)
  const saved = data ? { imageRouting: data.policy.imageRouting, videoRouting: data.policy.videoRouting } : null
  const routing = routingDraftFor(draft, saved)
  return { routing, setDraft, saved }
}

export function useRoutingEditor({ data, setData, loading, hasError, refresh, savePolicy }: RoutingEditorOptions) {
  const { routing, setDraft, saved } = useRoutingDraftSync(data)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [saving, setSaving] = useState(false)
  const readBlocked = loading || hasError
  const disabled = saving || readBlocked
  const routingDirty = routingEditorDirty(data, routing)

  async function save(event: FormEvent) {
    event.preventDefault()
    if (data === null || routing === null || disabled) return
    const patch = buildRoutingPatch(routing, data.policy)
    if (Object.keys(patch).length === 0) return
    setSaving(true)
    setFeedback(null)
    try {
      await savePolicy(patch)
      setData((previous) => previous ? { ...previous, policy: { ...previous.policy, ...patch } } : previous)
      setDraft(routing)
      setFeedback({ text: 'Thumbnail routing saved.' })
      notifyMediaChanged()
    } catch {
      setFeedback({ text: 'Could not save routing. Refresh to check the current policy.', error: true })
      void refresh()
    } finally {
      setSaving(false)
    }
  }

  function reset() {
    if (saved === null) return
    setDraft(saved)
    setFeedback(null)
  }

  function change(field: keyof RoutingDraft, value: RoutingMode) {
    if (routing === null) return
    setFeedback(null)
    setDraft({ ...routing, [field]: value })
  }

  return { routing, routingDirty, feedback, saving, disabled, save, reset, change }
}
