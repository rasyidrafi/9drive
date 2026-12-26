import { useState, type Dispatch, type SetStateAction, type FormEvent } from 'react'
import { useToast } from '@/components/ui/toast'
import type { Feedback } from '@/modules/storage/storage-feedback'
import {
  CUSTOM_MODEL_PRESET, isModelAgnosticTask, isPolicyDirty, policyDraft, policyPresets, taskIsAvailable, validatePolicyDraft,
  type AiPolicy, type AiPolicyTask, type Builtins, type ExactModelTask, type ImageWorker, type Task,
} from './machine-learning'
import { faceAnalysisPreset } from './machine-learning-workers'
import { api } from './settings-ml-api'
import type { Snapshot } from './settings-ml-snapshot'

type FormState = {
  draft: AiPolicy | null
  custom: Record<string, boolean>
  expandedModel: ExactModelTask | null
  inspectedModels: Record<string, string | undefined>
  saving: boolean
  feedback: Feedback | null
}

const initialState: FormState = {
  draft: null, custom: {}, expandedModel: null, inspectedModels: {}, saving: false, feedback: null,
}

function updateTaskState({ previous, task, fields }: { previous: FormState; task: Task; fields: Partial<AiPolicyTask> }): FormState {
  if (!previous.draft) return { ...previous, feedback: null }
  const resetFace = task === 'face.analysis' && fields.enabled === false
  return {
    ...previous,
    feedback: null,
    draft: {
      ...previous.draft,
      faceConsent: resetFace ? false : previous.draft.faceConsent,
      videoFaceConsent: resetFace ? false : previous.draft.videoFaceConsent,
      tasks: previous.draft.tasks.map(row => row.task === task ? { ...row, ...fields } : row),
    },
  }
}

function buildPolicyPayload(draft: AiPolicy, data: AiPolicy) {
  const tasks = draft.tasks.map(row => {
    if (row.enabled || isModelAgnosticTask(row.task)) return row
    const saved = data.tasks.find(item => item.task === row.task)
    return { ...row, modelId: saved?.modelId ?? '', modelRevision: saved?.modelRevision ?? '' }
  })
  return validatePolicyDraft(draft.consent ? { ...draft, tasks } : { ...data, consent: false, faceConsent: false })
}

function taskToggle({ task, enabled, data }: { task: Task; enabled: boolean; data: AiPolicy | null }): Partial<AiPolicyTask> {
  if (task !== 'face.analysis') return { enabled }
  const model = enabled ? faceAnalysisPreset : data?.tasks.find(row => row.task === task)
  return { enabled, modelId: model?.modelId ?? '', modelRevision: model?.modelRevision ?? '' }
}

function taskWithdrawal(data: AiPolicy, draft: AiPolicy): boolean {
  return !draft.consent || (data.faceConsent && !draft.faceConsent)
    || (data.videoFaceConsent && !draft.videoFaceConsent)
    || data.tasks.some(saved => saved.enabled && draft.tasks.some(row => row.task === saved.task && !row.enabled))
}

async function persistPolicy({ event, state, setState, snapshot, notify, onSaved }: {
  event: FormEvent
  state: FormState
  setState: Dispatch<SetStateAction<FormState>>
  snapshot: Snapshot<AiPolicy>
  notify: (message: string) => void
  onSaved: () => void
}) {
  event.preventDefault()
  const { draft } = state
  if (!draft || state.saving || snapshot.failed || !snapshot.data) return
  const result = buildPolicyPayload(draft, snapshot.data)
  if (typeof result === 'string') {
    setState(previous => ({ ...previous, feedback: { text: result, error: true } }))
    return
  }
  setState(previous => ({ ...previous, saving: true, feedback: null }))
  try {
    const saved = await api.savePolicy(result)
    snapshot.setData(saved)
    setState(previous => ({ ...previous, draft: policyDraft(saved), custom: {}, inspectedModels: {} }))
    notify('Automatic processing saved.')
    onSaved()
  } catch {
    setState(previous => ({ ...previous, feedback: { text: 'Could not confirm the change. Reload to verify your saved settings.', error: true } }))
  } finally {
    setState(previous => ({ ...previous, saving: false }))
  }
}

export function usePolicyEditor(snapshot: Snapshot<AiPolicy>, onSaved: () => void) {
  const { notify, toast } = useToast()
  const [state, setState] = useState<FormState>(initialState)
  const { data, loading, failed, reload } = snapshot
  const { draft } = state

  if (data && (!draft || (data.videoFaceEnabled === true) !== draft.videoFaceEnabled)) {
    setState(previous => ({ ...previous, draft: policyDraft(data) }))
  }

  const enabledCount = draft?.tasks.filter(row => row.enabled && (row.task !== 'face.analysis' || draft.faceConsent)).length ?? 0
  const derived = derivePolicyStatus({ snapshot, state })
  const commands = {
    updateTask: (task: Task, fields: Partial<AiPolicyTask>) => setState(previous => updateTaskState({ previous, task, fields })),
    setTaskEnabled: (task: Task, enabled: boolean) => setState(previous => updateTaskState({ previous, task, fields: taskToggle({ task, enabled, data }) })),
    toggleExpanded: (task: ExactModelTask) => setState(previous => ({ ...previous, expandedModel: previous.expandedModel === task ? null : task })),
    setCustom: (task: Task, value: boolean) => setState(previous => ({ ...previous, custom: { ...previous.custom, [task]: value } })),
    setInspected: (task: Task, value: string) => setState(previous => ({ ...previous, inspectedModels: { ...previous.inspectedModels, [task]: value } })),
    clearInspected: (task: Task) => setState(previous => ({
      ...previous,
      inspectedModels: Object.fromEntries(Object.entries(previous.inspectedModels).filter(([key]) => key !== task)),
    })),
    setFeedback: (feedback: Feedback | null) => setState(previous => ({ ...previous, feedback })),
    setConsent: (checked: boolean) => setState(previous => previous.draft ? { ...previous, feedback: null, draft: { ...previous.draft, consent: checked, faceConsent: false, videoFaceConsent: false } } : { ...previous, feedback: null }),
    setFaceConsent: (checked: boolean) => setState(previous => previous.draft ? { ...previous, feedback: null, draft: { ...previous.draft, faceConsent: checked, videoFaceConsent: false } } : { ...previous, feedback: null }),
    setVideoFaceConsent: (checked: boolean) => setState(previous => previous.draft ? { ...previous, draft: { ...previous.draft, videoFaceConsent: checked } } : previous),
    save: (event: FormEvent) => persistPolicy({ event, state, setState, snapshot, notify, onSaved }),
    resetDraft: () => {
      if (state.saving || !data) return
      setState(previous => ({ ...previous, custom: {}, inspectedModels: {}, draft: policyDraft(data), feedback: null }))
    },
  }
  return { toast, data, loading, failed, reload, draft, enabledCount, ...derived, saving: state.saving, feedback: state.feedback, custom: state.custom, expandedModel: state.expandedModel, inspectedModels: state.inspectedModels, commands }
}

function derivePolicyStatus({ snapshot, state }: { snapshot: Snapshot<AiPolicy>; state: FormState }) {
  const { data, loading, failed } = snapshot
  const { draft } = state
  const dirty = Boolean(data && draft && isPolicyDirty(draft, data))
  const withdrawing = Boolean(data && draft && taskWithdrawal(data, draft))
  const disabled = Boolean(state.saving || loading || failed || !data)
  return { dirty, withdrawing, disabled }
}

export type PolicyEditor = ReturnType<typeof usePolicyEditor>

function presetSelection({ presets, row, isCustom }: { presets: readonly ReturnType<typeof policyPresets>[number][]; row: AiPolicyTask; isCustom: boolean }) {
  const preset = isCustom ? undefined : presets.find(entry => entry.modelId === row.modelId.trim() && entry.modelRevision === row.modelRevision.trim())
  const selectedPreset = preset?.value ?? (isCustom || row.modelId !== '' || row.modelRevision !== '' ? CUSTOM_MODEL_PRESET : '')
  return { preset, selectedPreset }
}

function presetModelName({ preset, row }: { preset: ReturnType<typeof policyPresets>[number] | undefined; row: AiPolicyTask }) {
  if (preset !== undefined) return preset.label
  const trimmedId = row.modelId.trim()
  if (trimmedId === '') return 'No model selected'
  const trimmedRevision = row.modelRevision.trim()
  return `${trimmedId}${trimmedRevision !== '' ? ` · ${trimmedRevision}` : ''}`
}

export function resolveTaskPreset({ row, anyModel, builtins, custom }: {
  row: AiPolicyTask
  anyModel: boolean
  builtins: Builtins | null
  custom: Record<string, boolean>
}) {
  const presets = anyModel ? [] : policyPresetsFor(row, builtins)
  const isCustom = custom[row.task] === true
  const { preset, selectedPreset } = presetSelection({ presets, row, isCustom })
  return { presets, preset, selectedPreset, modelName: presetModelName({ preset, row }) }
}

function policyPresetsFor(row: AiPolicyTask, builtins: Builtins | null) {
  return policyPresets(row.task as ExactModelTask, builtins?.local)
}

export function resolveTaskDisplay({ row, draft, inspectedModels, preset, presets, selectedPreset }: {
  row: AiPolicyTask
  draft: AiPolicy
  inspectedModels: Record<string, string | undefined>
  preset: ReturnType<typeof policyPresets>[number] | undefined
  presets: readonly ReturnType<typeof policyPresets>[number][]
  selectedPreset: string
}) {
  const modelEditable = draft.consent && row.enabled
  const inspected = inspectedModels[row.task]
  const shownValue = modelEditable ? selectedPreset : (inspected ?? selectedPreset)
  const shownPreset = modelEditable ? preset : presets.find(entry => entry.value === shownValue)
  const inspecting = !modelEditable && inspected !== undefined
  return {
    modelEditable,
    shownValue,
    shownPreset,
    shownModelId: inspecting && shownPreset ? shownPreset.modelId : row.modelId,
    shownRevision: inspecting && shownPreset ? shownPreset.modelRevision : row.modelRevision,
  }
}

export function resolveTaskStatus({ row, face, draft, anyModel, workers }: {
  row: AiPolicyTask
  face: boolean
  draft: AiPolicy
  anyModel: boolean
  workers: ImageWorker[] | null
}) {
  const availability = workers === null ? null : taskIsAvailable({
    task: row.task, workers, modelId: row.modelId, modelRevision: row.modelRevision,
  })
  const status = face && !draft.faceConsent ? 'Awaiting consent'
    : !anyModel && (row.modelId === '' || row.modelRevision === '') ? 'Enter model details'
    : availability === false ? 'Waiting for a worker' : null
  return { status }
}
