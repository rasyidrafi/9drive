import { useState, type FormEvent } from 'react'
import { useToast } from '@/components/ui/toast'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { isPolicyDirty, policyDraft, profileCanRun, validatePolicyDraft, type AiPolicy, type AiPolicyTask, type AiProfile, type Task } from './machine-learning'
import { api } from './settings-ml-api'
import type { Snapshot } from './settings-ml-snapshot'

function taskWithdrawal(data: AiPolicy, draft: AiPolicy): boolean {
  return !draft.consent || (data.faceConsent && !draft.faceConsent)
    || (data.videoFaceConsent && !draft.videoFaceConsent)
    || data.tasks.some(saved => saved.enabled && draft.tasks.some(row => row.task === saved.task && !row.enabled))
}

function updateTask(row: AiPolicyTask, fields: { enabled?: boolean; profileId?: string | null }): AiPolicyTask {
  const enabled = fields.enabled ?? row.enabled
  return 'profileId' in row ? { ...row, enabled, profileId: fields.profileId === undefined ? row.profileId : fields.profileId } : { ...row, enabled }
}

function changedProfiles(data: AiPolicy, draft: AiPolicy) {
  return draft.tasks.filter(row => {
    if (!row.enabled || !('profileId' in row)) return false
    const saved = data.tasks.find(item => item.task === row.task)
    return !data.consent || !saved?.enabled || !('profileId' in saved) || saved.profileId !== row.profileId
  })
}

function profileChangeError({ saved, draft, profiles, analysisOnly }: {
  saved: AiPolicy; draft: AiPolicy; profiles: readonly AiProfile[]; analysisOnly: string | null
}) {
  if (!draft.consent) return null
  for (const row of changedProfiles(saved, draft)) {
    if (!('profileId' in row)) continue
    const profile = profiles.find(entry => entry.id === row.profileId && entry.task === row.task)
    if (!profile || !profileCanRun(profile)) return 'Choose an approved, available profile before saving.'
    if (profile.task === 'face.analysis' && profile.peoplePolicy === null && analysisOnly !== profile.id) {
      return 'Confirm that the chosen face profile does not add results to People.'
    }
  }
  return null
}

function policySubmission({ saved, draft, profiles, analysisOnly }: Parameters<typeof profileChangeError>[0]) {
  const result = validatePolicyDraft(draft.consent ? draft : { ...policyDraft(saved), consent: false })
  if (typeof result === 'string') return result
  return profileChangeError({ saved, draft, profiles, analysisOnly }) ?? result
}

function isStaleDraft(saved: AiPolicy | null, edited: AiPolicy | null): boolean {
  return saved !== null && edited !== null && (saved.policyVersion !== edited.policyVersion || saved.videoFaceEnabled !== edited.videoFaceEnabled)
}

function derivePolicyEditor({ snapshot, edited, saving }: { snapshot: Snapshot<AiPolicy>; edited: AiPolicy | null; saving: boolean }) {
  const { data, loading, failed } = snapshot
  const draft = edited ?? (data ? policyDraft(data) : null)
  return {
    draft,
    stale: isStaleDraft(data, edited),
    disabled: saving || loading || failed || data === null,
    dirty: Boolean(data && draft && isPolicyDirty(draft, data)),
  }
}

export function usePolicyEditor({ snapshot, profiles, onSaved }: {
  snapshot: Snapshot<AiPolicy>; profiles: readonly AiProfile[]; onSaved: () => void
}) {
  const { notify, toast } = useToast()
  const [edited, setEdited] = useState<AiPolicy | null>(null)
  const [analysisOnly, setAnalysisOnly] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [saving, setSaving] = useState(false)
  const { data, loading, failed, reload } = snapshot
  const { draft, stale, disabled, dirty } = derivePolicyEditor({ snapshot, edited, saving })

  function edit(change: (draft: AiPolicy) => AiPolicy) {
    if (draft) setEdited(change(draft))
    setFeedback(null)
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!data || !draft || disabled || stale) return
    const result = policySubmission({ saved: data, draft, profiles, analysisOnly })
    if (typeof result === 'string') {
      setFeedback({ text: result, error: true })
      return
    }
    setSaving(true)
    setFeedback(null)
    try {
      const saved = await api.savePolicy(result)
      snapshot.setData(saved)
      resetDraft()
      notify('Automatic processing saved.')
      onSaved()
    } catch {
      setFeedback({ text: 'Could not confirm the change. Refresh to check whether the saved settings have changed.', error: true })
    } finally {
      setSaving(false)
    }
  }

  function resetDraft() {
    setEdited(null)
    setAnalysisOnly(null)
    setFeedback(null)
  }

  const commands = {
    setTaskEnabled: (task: Task, enabled: boolean) => edit(current => ({
      ...current,
      tasks: current.tasks.map(row => {
        if (row.task !== task) return row
        const available = profiles.filter(profile => profile.task === task && profileCanRun(profile))
        const profileId = 'profileId' in row && row.profileId === null && enabled && available.length === 1 ? available[0]?.id : undefined
        return updateTask(row, { enabled, profileId })
      }),
      faceConsent: task === 'face.analysis' && !enabled ? false : current.faceConsent,
      videoFaceConsent: task === 'face.analysis' && !enabled ? false : current.videoFaceConsent,
    })),
    setProfile: (task: Task, profileId: string | null) => {
      setAnalysisOnly(null)
      edit(current => ({ ...current, tasks: current.tasks.map(row => row.task === task ? updateTask(row, { profileId }) : row) }))
    },
    confirmAnalysisOnly: setAnalysisOnly,
    setConsent: (consent: boolean) => edit(current => ({ ...current, consent, faceConsent: false, videoFaceConsent: false })),
    setFaceConsent: (faceConsent: boolean) => edit(current => ({ ...current, faceConsent, videoFaceConsent: false })),
    setVideoFaceConsent: (videoFaceConsent: boolean) => edit(current => ({ ...current, videoFaceConsent })),
    save,
    resetDraft,
  }

  return {
    toast, data, loading, failed, reload, draft, disabled, stale, saving, feedback, analysisOnly, commands,
    enabledCount: draft?.tasks.filter(row => row.enabled && (row.task !== 'face.analysis' || draft.faceConsent)).length ?? 0,
    dirty,
    withdrawing: Boolean(data && draft && taskWithdrawal(data, draft)),
  }
}

export type PolicyEditor = ReturnType<typeof usePolicyEditor>
