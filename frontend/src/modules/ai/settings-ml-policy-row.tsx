import { ChevronDown, Image as ImageIcon, Layers, Scan, ScanFace, ScanText, Tags } from 'lucide-react'
import { Input } from '@/components/ui/input'
import {
  CUSTOM_MODEL_PRESET, faceDisclosure, isModelAgnosticTask, registeredForTask, taskNames,
  type AiPolicy, type AiPolicyTask, type Builtins, type ExactModelTask, type ImageWorker,
} from './machine-learning'
import { faceAnalysisPreset } from './machine-learning-workers'
import { videoNotice } from './settings-ml-notices'
import type { PolicyEditor } from './settings-ml-policy-state'
import { resolveTaskDisplay, resolveTaskPreset, resolveTaskStatus } from './settings-ml-policy-state'
import { workerStatusLabel } from './settings-ml-worker-presentation'

const taskDetails = {
  'image.classification': [Tags, 'Label images by category'],
  'image.object_detection': [Scan, 'Locate objects in an image'],
  'image.ocr': [ScanText, 'Read text in images'],
  'image.caption': [ImageIcon, 'Write a short description'],
  'image.embedding': [Layers, 'Create vectors for similarity search'],
  'face.analysis': [ScanFace, 'Locate faces and create biometric vectors'],
} as const

export function BuiltinBadge() {
  return <span className="inline-block rounded-[5px] border border-line bg-selected px-1.5 text-[11px] font-semibold text-accent">Built-in</span>
}

function RegisteredWorker({ task, worker, builtins }: { task: AiPolicyTask['task']; worker: ImageWorker; builtins: Builtins | null }) {
  const local = builtins?.local.find(entry => entry.workerId === worker.id)
  const online = local?.online ?? worker.online
  const status = worker.status === 'paused' ? 'Paused' : worker.status === 'active' ? (online ? 'Online' : 'Offline') : workerStatusLabel(worker.status)
  return <li className="break-words">
    <div className="flex flex-wrap items-center gap-2"><span className="font-medium text-ink">{worker.name}</span>
      {local && <BuiltinBadge />}
      {status}
    </div>
    {worker.grants.filter(grant => grant.task === task).map(grant => <div key={`${grant.modelId}:${grant.modelRevision}`} className="mt-0.5 [overflow-wrap:anywhere]">{grant.modelId} · {grant.modelRevision}</div>)}
  </li>
}

export function RegisteredWorkers({ task, workers, builtins }: { task: AiPolicyTask['task']; workers: ImageWorker[]; builtins: Builtins | null }) {
  const registered = registeredForTask(task, workers)
  const count = registered.length
  return <details className="group ml-9 mr-3 mb-3 text-xs">
    <summary className="flex w-fit cursor-pointer items-center gap-1 font-medium text-accent list-none">
      <ChevronDown size={14} aria-hidden="true" className="-rotate-90 group-open:rotate-0" />
      {count} {count === 1 ? 'worker' : 'workers'} registered
    </summary>
    <ul className="mt-2 space-y-2 border-l border-line pl-3 text-dim">
      {count === 0 && <li>Enable a built-in worker or register an external worker in Workers.</li>}
      {registered.map(worker => <RegisteredWorker key={worker.id} task={task} worker={worker} builtins={builtins} />)}
    </ul>
  </details>
}

function localModelLabel(local: Builtins['local'][number] | undefined): string {
  if (!local) return 'Model selected by the worker'
  const name = local.modelName !== '' ? local.modelName : local.modelId !== '' ? local.modelId : 'Model not reported'
  return `Built-in: ${name}`
}

function TaskHeader({ editor, row, draft, anyModel, localModel, status }: {
  editor: PolicyEditor
  row: AiPolicyTask
  draft: AiPolicy
  anyModel: boolean
  localModel: Builtins['local'][number] | undefined
  status: string | null
}) {
  const [Icon, description] = taskDetails[row.task]
  return <label className="policy-row ai-task-row cursor-pointer" title={description}>
    <Icon size={17} aria-hidden="true" className={row.enabled ? 'shrink-0 text-accent' : 'shrink-0 text-dim'} />
    <span className="min-w-0">
      <span className="block font-medium">{taskNames[row.task]}</span>
      <span className="storage-meta block">{anyModel ? localModelLabel(localModel) : description}</span>
      {draft.consent && row.enabled && status !== null && <span className="block text-xs text-accent">{status}</span>}
    </span>
    <input type="checkbox" role="switch" className="policy-switch" aria-label={taskNames[row.task]} checked={row.enabled} disabled={!draft.consent} onChange={(event) => {
      editor.commands.clearInspected(row.task)
      editor.commands.setTaskEnabled(row.task, event.target.checked)
    }} />
  </label>
}

function PresetOptions({ presets }: { presets: readonly ReturnType<typeof resolveTaskPreset>['presets'][number][] }) {
  const builtins = presets.filter(entry => entry.builtin === true)
  const others = presets.filter(entry => entry.builtin !== true)
  return <>
    <option value="">Choose a preset…</option>
    {builtins.length > 0 && <optgroup label="On this server">
      {builtins.map(entry => <option key={entry.value} value={entry.value} data-builtin="true">{entry.label}</option>)}
    </optgroup>}
    <optgroup label="Other models">
      {others.map(entry => <option key={entry.value} value={entry.value}>{entry.label}</option>)}
    </optgroup>
    <option value={CUSTOM_MODEL_PRESET}>Custom…</option>
  </>
}

function ModelSelect({ editor, row, presets, shownValue, shownPreset, modelEditable }: {
  editor: PolicyEditor
  row: AiPolicyTask
  presets: ReturnType<typeof resolveTaskPreset>['presets']
  shownValue: string
  shownPreset: ReturnType<typeof resolveTaskPreset>['preset'] | undefined
  modelEditable: boolean
}) {
  const note = shownPreset?.note !== undefined && shownPreset.note !== '' ? ` — ${shownPreset.note}` : ''
  return <label className="storage-field">
    <span className="flex items-center gap-2">{modelEditable ? 'Model preset' : 'Inspect model preset'} {shownPreset?.builtin === true && <BuiltinBadge />}</span>
    <select value={shownValue} onChange={event => {
      const value = event.target.value
      if (!modelEditable) { editor.commands.setInspected(row.task, value); return }
      editor.commands.setCustom(row.task, value === CUSTOM_MODEL_PRESET)
      const chosen = presets.find(entry => entry.value === value)
      if (chosen) editor.commands.updateTask(row.task, { modelId: chosen.modelId, modelRevision: chosen.modelRevision })
      else if (value === '') editor.commands.updateTask(row.task, { modelId: '', modelRevision: '' })
      else editor.commands.setFeedback(null)
    }}>
      <PresetOptions presets={presets} />
    </select>
    {shownPreset
      ? <span className="storage-meta">{shownPreset.meta}{note}</span>
      : shownValue === CUSTOM_MODEL_PRESET
        ? <span className="storage-meta">Custom model — type the exact ID and revision your worker uses.</span> : null}
  </label>
}

function ModelInputs({ editor, row, preset, modelEditable, shownModelId, shownRevision }: {
  editor: PolicyEditor
  row: AiPolicyTask
  preset: ReturnType<typeof resolveTaskPreset>['preset'] | undefined
  modelEditable: boolean
  shownModelId: string
  shownRevision: string
}) {
  return <div className="storage-columns">
    <label className="storage-field">Default model ID<Input readOnly={!modelEditable || preset?.builtin === true} className="read-only:bg-inset" maxLength={96} autoCapitalize="off" spellCheck={false} value={shownModelId} onChange={(event) => editor.commands.updateTask(row.task, { modelId: event.target.value })} /></label>
    <label className="storage-field">Default model revision<Input readOnly={!modelEditable || preset?.builtin === true} className="read-only:bg-inset" maxLength={96} autoCapitalize="off" spellCheck={false} value={shownRevision} onChange={(event) => editor.commands.updateTask(row.task, { modelRevision: event.target.value })} /></label>
  </div>
}

function TaskConsents({ editor, row, draft }: { editor: PolicyEditor; row: AiPolicyTask; draft: AiPolicy }) {
  if (row.task !== 'face.analysis' || !draft.consent || !row.enabled) return null
  return <>
    <label className="storage-check">
      <input type="checkbox" checked={draft.faceConsent} onChange={(event) => editor.commands.setFaceConsent(event.target.checked)} />
      <span>I consent to automatic face analysis for new uploads. <span className="storage-meta block">{faceDisclosure}</span></span>
    </label>
    {editor.data?.videoFaceEnabled === true && <label className="storage-check">
      <input type="checkbox" disabled={!draft.faceConsent} checked={draft.videoFaceConsent} onChange={event => editor.commands.setVideoFaceConsent(event.target.checked)} />
      <span>I also allow face analysis on new video uploads. <span className="storage-meta block">{videoNotice}</span></span>
    </label>}
  </>
}


function ExactModelDetails({ editor, row, draft, presets, preset, modelName, display }: {
  editor: PolicyEditor
  row: AiPolicyTask
  draft: AiPolicy
  presets: ReturnType<typeof resolveTaskPreset>['presets']
  preset: ReturnType<typeof resolveTaskPreset>['preset'] | undefined
  modelName: string
  display: ReturnType<typeof resolveTaskDisplay>
}) {
  const expanded = editor.expandedModel === row.task
  const modelId = `ml-model-${row.task.replaceAll('.', '-')}`
  const warn = display.shownPreset?.warn
  return <div className="storage-stack px-3 pb-3 sm:pl-9">
    <button type="button" className="flex w-fit items-start gap-1 text-left text-accent text-[13px] font-medium"
      aria-expanded={expanded} aria-controls={modelId} onClick={() => editor.commands.toggleExpanded(row.task as ExactModelTask)}>
      <ChevronDown size={15} aria-hidden="true" className={expanded ? 'shrink-0' : 'shrink-0 -rotate-90'} />
      <span>Advanced model settings · {modelName}</span>
    </button>
    <div id={modelId} hidden={!expanded}>
      <div className="storage-stack mt-3">
        <ModelSelect editor={editor} row={row} presets={presets} shownValue={display.shownValue}
          shownPreset={display.shownPreset} modelEditable={display.modelEditable} />
        <ModelInputs editor={editor} row={row} preset={preset} modelEditable={display.modelEditable}
          shownModelId={display.shownModelId} shownRevision={display.shownRevision} />
        {!display.modelEditable && <p className="storage-meta">{draft.consent ? 'Preview only; enable this task to change its saved model.' : 'Preview only; allow automatic processing and enable this task to change its saved model.'}</p>}
      </div>
    </div>
    {warn !== undefined && warn !== '' && <p className="storage-notice" role="status"><span>{warn}</span></p>}
  </div>
}

function FaceModelDetails({ editor, row, draft }: { editor: PolicyEditor; row: AiPolicyTask; draft: AiPolicy }) {
  if (!row.enabled) return null
  return <div className="storage-stack px-3 pb-3 sm:pl-9">
    <p className="storage-meta">Face model: {faceAnalysisPreset.label} · {faceAnalysisPreset.modelRevision}</p>
    <TaskConsents editor={editor} row={row} draft={draft} />
  </div>
}

export function PolicyTaskDetails({ rows, workers, builtins }: {
  rows: AiPolicyTask[]
  workers: ImageWorker[] | null
  builtins: Builtins | null
}) {
  return <details className="mt-3 text-[13px]"><summary className="cursor-pointer font-medium text-accent">Task details &amp; worker availability</summary>
    {rows.map(row => <div key={row.task} className="mt-3"><strong>{taskNames[row.task]}</strong><p className="storage-meta">{taskDetails[row.task][1]}</p>{row.enabled && workers !== null && <RegisteredWorkers task={row.task} workers={workers} builtins={builtins} />}</div>)}
  </details>
}

export function PolicyTaskRow({ editor, row, draft, workers, builtins }: {
  editor: PolicyEditor
  row: AiPolicyTask
  draft: AiPolicy
  workers: ImageWorker[] | null
  builtins: Builtins | null
}) {
  const anyModel = isModelAgnosticTask(row.task)
  const face = row.task === 'face.analysis'
  const localModel = builtins?.local.find(worker => worker.task === row.task)
  const { presets, preset, selectedPreset, modelName } = resolveTaskPreset({ row, anyModel, builtins, custom: editor.custom })
  const display = resolveTaskDisplay({ row, draft, inspectedModels: editor.inspectedModels, preset, presets, selectedPreset })
  const { status } = resolveTaskStatus({ row, face, draft, anyModel, workers })
  return <li key={row.task} className="min-w-0 border-b border-line">
    <TaskHeader editor={editor} row={row} draft={draft} anyModel={anyModel} localModel={localModel} status={status} />
    {face && <FaceModelDetails editor={editor} row={row} draft={draft} />}
    {!anyModel && !face && <ExactModelDetails editor={editor} row={row} draft={draft} presets={presets} preset={preset} modelName={modelName} display={display} />}
  </li>
}
